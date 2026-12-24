/**
 * ReinLab Cinematic Walkthrough v4 (Director's Cut) — 8-Act Promo Film Script & 112 BPM Beat-Locked Timeline
 *
 * All VO durations are measured via `ffprobe` from the neural audio in `public/tour/`
 * (see `public/tour/manifest.json`).
 *
 * Total runtime: 322.500s (150.5 bars @ 112 BPM, 5m 22.5s):
 *   - Act 01 ACCESS   : Bar   0 ..   7  (  0.000s –  15.000s,  7.0 bars)
 *   - Act 02 ARCHIVE  : Bar   7 ..  14  ( 15.000s –  30.000s,  7.0 bars)
 *   - Act 03 RSCH     : Bar  14 ..  36  ( 30.000s –  77.143s, 22.0 bars)
 *   - Act 04 CURR     : Bar  36 ..  64  ( 77.143s – 137.143s, 28.0 bars) [3D ArchiveField transit + live read-aloud]
 *   - Act 05 CRTV     : Bar  64 ..  93  (137.143s – 199.286s, 29.0 bars) [3D ArchiveField transit + Shot 8 dual MP4]
 *   - Act 06 EXPL     : Bar  93 .. 116  (199.286s – 248.571s, 23.0 bars) [3D ArchiveField transit + 3D Whitebox + Rehearse]
 *   - Act 07 ENGR     : Bar 116 .. 143  (248.571s – 306.429s, 27.0 bars) [3D ArchiveField transit + Explainer MP4 + Live Verify]
 *   - Act 08 OPEN JAW : Bar 143 .. 150.5(306.429s – 322.500s,  7.5 bars) [Bar 150.0 downbeat open-jaw-cut]
 */

import type { LockdownStage } from './tourStore';

export const TOUR_BPM = 112;
export const TOUR_BEAT_SEC = 60 / TOUR_BPM;
export const TOUR_BAR_SEC = TOUR_BEAT_SEC * 4;
export const TOUR_BGM_URL = '/tour/bgm.mp3';
export const TOUR_SHOWCASE_IDS_URL = '/tour/showcase-ids.json';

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
  zh: string;
  voice?: TourVoiceRole;
}

export interface TourVoClip {
  id: string;
  url: string;
  /** Offset in seconds relative to this act's startSec. */
  atSec: number;
  /** Exact measured ffprobe duration in seconds. */
  durationSec: number;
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
   * Inter-lab 3D ArchiveField transition (~4.6–5.2s, zero loading flash):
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
   * Types `promptText` into `#curr-tutor-ta` (no submit), opens pre-staged Whiteboard + clicks `重放板书`,
   * opens pre-staged Anatomy machine, and opens pre-staged Practice Game — closing each cleanly.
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
   * auto-logs into live `/t/eng2_d2fecb68/admin/` iframe via existing loopback endpoint if on login page,
   * and triggers `↻ 回放` (`replayTraceOnIframe`) showing `#rh-takeover-layer` spotlight/cursor/HUD + green `通过` badge.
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
  /** Primary VO MP3 URL for this act. */
  voUrl: string;
  /** Delay in seconds from act startSec before primary VO begins. */
  voDelaySec: number;
  /** Exact measured duration of primary VO in seconds. */
  voDurationSec: number;
  /** Full list of VO clips in this act. */
  voClips: TourVoClip[];
  /** Bilingual subtitles timed relative to act startSec. */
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
    voDelaySec: 0.8,
    voDurationSec: 12.936,
    voClips: [
      { id: 'vo-01', url: '/tour/vo-01.mp3', atSec: 0.8, durationSec: 12.936, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 7.1,
        en: 'Welcome to ReinLab LLC. ReinLab is a personal AI research and creation operating system—',
        zh: '欢迎来到 ReinLab LLC。ReinLab 是一套面向个人的 AI 研究与创作操作系统——',
        voice: 'narrator',
      },
      {
        atSec: 7.1,
        endSec: 13.8,
        en: 'where intelligence works inside specialized labs, bound by one archive and one disciplined craft.',
        zh: '让智能驻留于各司其职的专业实验室，由同一档案库与精密工艺紧密联结。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'lockdown', stage: 'boot' } },
      { atSec: 0.15, action: { type: 'navigate', search: '?preview=login' } },
      { atSec: 2.0, action: { type: 'lockdown', stage: 'none' } },
      {
        atSec: 3.1,
        action: { type: 'login-type', field: 'identity', value: 'JakeMiler', durationMs: 1100 },
      },
      {
        atSec: 4.9,
        action: { type: 'login-type', field: 'key', value: 'RHINE-SHOWCASE', durationMs: 850 },
      },
      { atSec: 6.9, action: { type: 'login-submit' } },
      {
        atSec: 10.2,
        action: { type: 'navigate', search: '?preview=entry&design=mobius', sfx: 'extract' },
      },
    ],
  },

  // =========================================================================
  // ACT 02 · ARCHIVE (15.000s – 30.000s | 7.0 bars @ 112 BPM)
  // Möbius orbit -> 3D ArchiveField -> extract X—013 -> EmblemTransit into RSCH
  // =========================================================================
  {
    id: 'act-02-archive',
    num: 2,
    code: 'ARCHIVE',
    label: '莫比乌斯档案',
    en: 'MÖBIUS SELECTOR // 3D ARCHIVE FIELD',
    startSec: 15.0,
    durationSec: 15.0,
    voUrl: '/tour/vo-02.mp3',
    voDelaySec: 0.5,
    voDurationSec: 13.968,
    voClips: [
      { id: 'vo-02', url: '/tour/vo-02.mp3', atSec: 0.5, durationSec: 13.968, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.5,
        endSec: 6.8,
        en: 'Every mission begins at the Möbius selector. Orbit across seven laboratories, lock onto Research,',
        zh: '每一项任务都始于莫比乌斯选择器。在七座实验室间环轨巡航，锁定实验研究台，',
        voice: 'narrator',
      },
      {
        atSec: 6.8,
        endSec: 14.5,
        en: 'step into the three-dimensional archive field—extract dossier X—013, and drop straight into the swarm.',
        zh: '步入三维档案场，抽取 X—013 案卷，径直落入多智能体群研现场。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'navigate', search: '?preview=entry&design=mobius' } },
      // Index 0 = CURR -> +2 = ENGR -> -1 = RSCH (index 1)
      { atSec: 1.2, action: { type: 'key', key: 'ArrowRight', repeat: 2, intervalMs: 780 } },
      { atSec: 3.1, action: { type: 'key', key: 'ArrowLeft', repeat: 1, intervalMs: 600 } },
      {
        atSec: 4.8,
        action: {
          type: 'navigate',
          search: '?preview=files&studio=research&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      { atSec: 7.0, action: { type: 'key', key: 'ArrowDown', repeat: 1, intervalMs: 500 } },
      { atSec: 8.0, action: { type: 'key', key: 'ArrowUp', repeat: 1, intervalMs: 500 } },
      {
        atSec: 9.2,
        action: { type: 'click', selector: '.fx-access', beaconLabel: 'EXTRACT X—013', sfx: 'extract' },
      },
      {
        atSec: 12.4,
        action: { type: 'click', selector: '.fp-go', beaconLabel: 'ENTER RSCH SWARM', sfx: 'transit' },
      },
    ],
  },

  // =========================================================================
  // ACT 03 · RSCH — RESEARCH LABORATORY (30.000s – 77.143s | 22.0 bars)
  // Human-First Arc on `rschProposal` (`50600bf4`, 未成年人网络游戏防沉迷政策提案选题):
  //   02 群研 (Lead AI typing + budget -> 6-role team -> 02 通信 264 msgs -> 03 留言板 -> 04 汇总)
  //   -> 01 定稿 (manuscript scroll + inline citation provenance drawer)
  //   -> 03 证据库 (1-to-1 verifiable sources)
  // =========================================================================
  {
    id: 'act-03-rsch',
    num: 3,
    code: 'RSCH',
    label: '01 实验研究',
    en: 'SECTION 01 // RESEARCH LABORATORY',
    startSec: 30.0,
    durationSec: 47.143,
    voUrl: '/tour/vo-03a.mp3',
    voDelaySec: 1.0,
    voDurationSec: 26.664,
    voClips: [
      { id: 'vo-03a', url: '/tour/vo-03a.mp3', atSec: 1.0, durationSec: 26.664, role: 'narrator' },
      { id: 'vo-03b', url: '/tour/vo-03b.mp3', atSec: 29.0, durationSec: 15.048, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 1.0,
        endSec: 9.8,
        en: "Laboratory one: Research. Don't ask one chatbot for a guess—hand a real policy question, youth gaming regulation, to a Lead AI with a hard budget ceiling.",
        zh: '第一实验室：实验研究台。别向单一聊天框要快餐答案——把「未成年人网游防沉迷政策」交给带硬预算上限的负责人 AI。',
        voice: 'narrator',
      },
      {
        atSec: 9.8,
        endSec: 15.4,
        en: 'On the left, a six-role swarm deploys: researchers, Critic, and Verifier.',
        zh: '左侧六席专职群研编队即刻展开：多路研究员、独立反驳者与回源核实者。',
        voice: 'narrator',
      },
      {
        atSec: 15.4,
        endSec: 27.7,
        en: 'Inside the Communication Bus, two hundred sixty-four messages debate, refute, and verify every claim—locking decisions on the Board and distilling verified findings under budget.',
        zh: '实时通信总线内，264 条消息公开交锋、反驳并逐条核验——在留言板落盘审校结论，于预算内汇总出可信发现。',
        voice: 'narrator',
      },
      {
        atSec: 29.0,
        endSec: 38.2,
        en: 'Now step into Master Deliverable. Refine the formal policy proposal with AI—click any inline citation to flash its provenance on the spot.',
        zh: '切入 01 定稿，与 AI 协作精修正式政策提案——轻点任一行内引文，即刻弹出原文溯源。',
        voice: 'narrator',
      },
      {
        atSec: 38.2,
        endSec: 44.1,
        en: 'Finally, open the Evidence Vault: every paragraph maps one-to-one to auditable sources.',
        zh: '打开 03 证据库：文稿中的每一段论断，均与可核验原始信源一一对应。',
        voice: 'narrator',
      },
    ],
    cues: [
      // Land human-first on `02 群研` (任务树 + right-side Lead AI `负责人` dock)
      {
        atSec: 0.0,
        action: { type: 'navigate-showcase', key: 'rschProposal', face: 'swarm', sfx: 'shutter' },
      },
      {
        atSec: 3.2,
        action: {
          type: 'type-input',
          selector: 'aside.ad form.ad-input textarea',
          text: '深度调研未成年人网络游戏防沉迷政策：拆解国内规则、企业激励、海外对照与黑产漏洞，总预算上限 20 元。',
          durationMs: 2800,
          beaconLabel: 'LEAD AI · TOPIC & BUDGET',
        },
      },
      {
        atSec: 9.0,
        action: {
          type: 'spotlight',
          selector: '.sw-roster',
          beaconLabel: '6-ROLE SWARM TEAM',
          durationMs: 2800,
          sfx: 'click',
        },
      },
      {
        atSec: 12.6,
        action: {
          type: 'click-tab',
          label: '通信',
          scope: '.rc-modes',
          beaconLabel: '02 通信 · 264 MSGS',
        },
      },
      {
        atSec: 14.0,
        action: { type: 'scroll-panel', selector: 'aside.sw-log ol', toRatio: 0.44, durationMs: 3200 },
      },
      {
        atSec: 17.6,
        action: { type: 'scroll-panel', selector: 'aside.sw-log ol', toRatio: 0.88, durationMs: 2600 },
      },
      {
        atSec: 20.8,
        action: {
          type: 'click-tab',
          label: '留言板',
          scope: '.rc-modes',
          beaconLabel: '03 AUDIT BOARD',
        },
      },
      {
        atSec: 24.4,
        action: {
          type: 'click-tab',
          label: '汇总',
          scope: '.rc-modes',
          beaconLabel: '04 SYNTHESIS',
        },
      },
      {
        atSec: 25.4,
        action: { type: 'scroll-panel', selector: '.sw-synth.syn', toRatio: 0.54, durationMs: 2600 },
      },

      // Switch to `01 定稿` -> scroll polished formal proposal -> click inline citation -> flash provenance
      {
        atSec: 29.0,
        action: {
          type: 'click-tour',
          target: 'rsch-master',
          fallbackLabel: '定稿',
          beaconLabel: '01 MASTER DELIVERABLE',
          sfx: 'shutter',
        },
      },
      {
        atSec: 30.8,
        action: { type: 'scroll-panel', selector: '.rc-master-scroll', toRatio: 0.34, durationMs: 2600 },
      },
      {
        atSec: 34.0,
        action: {
          type: 'click',
          selector: '.rc-ed-article button.rc-anchor',
          beaconLabel: 'INLINE CITATION PROVENANCE',
          sfx: 'extract',
        },
      },
      {
        atSec: 37.8,
        action: {
          type: 'click',
          selector: 'aside.rc-cite-drawer > header button',
          textMatch: '关闭',
          sfx: 'click',
        },
      },

      // Switch to `03 证据库` -> 1-to-1 auditable sources
      {
        atSec: 39.2,
        action: {
          type: 'click-tour',
          target: 'rsch-vault',
          fallbackLabel: '证据库',
          beaconLabel: '03 EVIDENCE VAULT',
          sfx: 'shutter',
        },
      },
      {
        atSec: 40.8,
        action: { type: 'scroll-panel', selector: '.rc-vault-scroll', toRatio: 0.48, durationMs: 3800 },
      },
    ],
  },

  // =========================================================================
  // ACT 04 · CURR — CURRICULUM STUDIO (77.143s – 137.143s | 28.0 bars)
  // 3D ArchiveField transit (RSCH -> CURR 古苏美尔语)
  // -> 6-Course Shelf (Canonical vs Niche)
  // -> 01 澄清与契约 -> 02 群研与藏书 -> 03 技能地图
  // -> 04 深度学习 (LIVE 朗读本页 + VO gap + Companion WB/Anatomy/Game)
  // -> 05 考场 (350ms Seal Tear) + Hermes 测写师
  // =========================================================================
  {
    id: 'act-04-curr',
    num: 4,
    code: 'CURR',
    label: '02 学科课程',
    en: 'SECTION 02 // CURRICULUM STUDIO',
    startSec: 77.143,
    durationSec: 60.0,
    voUrl: '/tour/vo-04a.mp3',
    voDelaySec: 0.8,
    voDurationSec: 33.024,
    voClips: [
      { id: 'vo-04a', url: '/tour/vo-04a.mp3', atSec: 0.8, durationSec: 33.024, role: 'narrator' },
      // 4.776s live-TTS silence window (33.824s -> 38.600s) for `朗读本页`!
      { id: 'vo-04b', url: '/tour/vo-04b.mp3', atSec: 38.6, durationSec: 19.968, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 6.4,
        en: 'Back to the 3D archive: pull Ancient Sumerian in Curriculum Studio. Clarify and master literally any subject.',
        zh: '回到三维档案场，切入学科课程台并抽取《古苏美尔语》——任何学科，皆可从零厘清并系统掌握。',
        voice: 'narrator',
      },
      {
        atSec: 6.4,
        endSec: 14.5,
        en: 'On the shelf, canonical degrees—Statistics, Macroeconomics, Molecular Biology—stand beside niche domains: Quant Trading, airline fares, and Ancient Sumerian.',
        zh: '课程架上，数理统计、宏观经济、分子细胞生物等大学经典学科，与量化交易、ATPCO 国际运价、古苏美尔语等冷门专辑并列。',
        voice: 'narrator',
      },
      {
        atSec: 14.5,
        endSec: 19.0,
        en: 'Type a goal in Contract to build a charter.',
        zh: '在 01 澄清与契约写下目标，即时生成定制学习契约。',
        voice: 'narrator',
      },
      {
        atSec: 19.0,
        endSec: 28.4,
        en: 'In Library, three experts align top syllabi with open books, YouTube, and GitHub—plus Research Swarm dispatch.',
        zh: '在 02 群研与藏书，三席专家会审名校公开大纲，汇聚开源书籍、YouTube 课程与 GitHub 语料，并支持一键跳研究台派发群研。',
        voice: 'narrator',
      },
      {
        atSec: 28.4,
        endSec: 33.8,
        en: 'Chart the Skill Map, enter Deep Learning, and listen aloud.',
        zh: '排布 03 技能地图，步入 04 深度学习，先听本页实景朗读。',
        voice: 'narrator',
      },
      // 33.8s -> 38.6s: uncluttered live `朗读本页` TTS listening moment
      {
        atSec: 38.6,
        endSec: 49.4,
        en: 'Stuck on a passage? Ask your Companion Tutor to draw it. Live whiteboard strokes sketch the intuition, interactive anatomy machines test the grammar, and practice games drill real cuneiform.',
        zh: '卡壳了？让伴学助手直接画图讲解：实时板书回放笔触、互动原理机亲手拆解文法、练习游戏直面真实楔形文字泥板。',
        voice: 'narrator',
      },
      {
        atSec: 49.4,
        endSec: 58.6,
        en: 'Flexible learning, strict verification: unseal the Exam Packet when ready, while Hermes continuously profiles how you learn.',
        zh: '学得灵活，考得严格：准备就绪便撕开 05 考场密封卷袋，而测写师全程持续刻画你的能力画像。',
        voice: 'narrator',
      },
    ],
    cues: [
      // 0.0s – 5.2s: 3D ArchiveField inter-lab jump RSCH -> CURR (`古苏美尔语`)
      {
        atSec: 0.0,
        action: {
          type: 'archive-transit',
          fromStudio: 'research',
          fromKey: 'rschProposal',
          toStudio: 'curriculum',
          toKey: 'currFeatured',
          cassetteLabel: 'CURR · 古苏美尔语',
          fieldDwellMs: 1150,
        },
      },
      // Open course shelf briefly to show Canonical vs Niche breadth
      {
        atSec: 6.2,
        action: { type: 'open-dossier-menu', beaconLabel: '06 COURSES · 标化 & 非标' },
      },
      { atSec: 12.6, action: { type: 'close-dossier-menu' } },

      // `01 澄清与契约`: simulated goal typing + charter spotlight + next step
      {
        atSec: 13.0,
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
        atSec: 13.8,
        action: {
          type: 'type-input',
          selector: '#curr-chat-ta',
          text: '零基础自学古苏美尔语，目标 12 周能独立转写并读懂乌尔第三王朝简短碑铭。',
          durationMs: 2100,
          beaconLabel: 'LEARNING GOAL',
        },
      },
      {
        atSec: 16.4,
        action: {
          type: 'spotlight',
          selector: '#curr-v01 .curr-charter',
          beaconLabel: 'LIVE SYLLABUS CHARTER',
          durationMs: 1900,
          sfx: 'extract',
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

      // `02 群研与藏书`: 3-seat experts + 8 world-top syllabi + books/PDF + YouTube + GitHub + `跳研究台`
      {
        atSec: 19.6,
        action: {
          type: 'spotlight',
          selector: '.curr-persp',
          beaconLabel: '三席专家会审',
          durationMs: 1800,
          sfx: 'click',
        },
      },
      {
        atSec: 21.6,
        action: { type: 'scroll-panel', selector: '#curr-v02 .curr-lib-scroll', toRatio: 0.42, durationMs: 2000 },
      },
      {
        atSec: 23.8,
        action: { type: 'scroll-panel', selector: '#curr-v02 .curr-lib-scroll', toRatio: 0.88, durationMs: 2000 },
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

      // `03 技能地图`: click U1 mastery node
      {
        atSec: 28.0,
        action: {
          type: 'click-tour',
          target: 'curr-step03',
          fallbackLabel: '技能地图',
          beaconLabel: '03 SKILL MAP',
          sfx: 'shutter',
        },
      },
      {
        atSec: 29.4,
        action: {
          type: 'click',
          selector: '.curr-node[data-nid="U1"]',
          beaconLabel: 'U1 · MASTERY DEPENDENCIES',
          sfx: 'click',
        },
      },

      // `04 深度学习`: LIVE `朗读本页` (3.6s VO silence + smooth BGM duck to 0.16!)
      {
        atSec: 31.8,
        action: {
          type: 'click-tour',
          target: 'curr-step04',
          fallbackLabel: '深度学习',
          beaconLabel: '04 DEEP LEARNING',
          sfx: 'shutter',
        },
      },
      {
        atSec: 34.2,
        action: { type: 'audio-duck', gain: 0.16, fadeMs: 240 },
      },
      {
        atSec: 34.2,
        action: {
          type: 'curr-read-aloud',
          durationMs: 3600,
          duckGain: 0.16,
          beaconLabel: '▶ 朗读本页 · LIVE TTS',
        },
      },
      {
        atSec: 38.0,
        action: { type: 'audio-duck', gain: null, fadeMs: 300 },
      },

      // Companion Tutor: simulated prompt + pre-staged Whiteboard stroke replay + Anatomy + Game
      {
        atSec: 38.6,
        action: {
          type: 'curr-companion-demo',
          promptText: '这段没听懂，画图讲一下',
          typeDurationMs: 1400,
          whiteboardHoldMs: 3200,
          anatomyHoldMs: 2700,
          gameHoldMs: 2700,
        },
      },

      // `05 考场` (350ms seal tear) + Hermes `测写师` modal
      {
        atSec: 50.6,
        action: {
          type: 'curr-exam-unseal',
          deskHoldMs: 2400,
          profilerHoldMs: 2800,
        },
      },
    ],
  },

  // =========================================================================
  // ACT 05 · CRTV — CREATIVE STUDIO (137.143s – 199.286s | 29.0 bars)
  // 3D ArchiveField transit (CURR -> CRTV 天津国家海洋博物馆宣传片)
  // -> 01 世界 (解语花 typing + 1:1 3D halls + 派群研采景 peek)
  // -> 02 正文 (script beat)
  // -> 03 分镜 (Live 3D Orbit -> Shot 06 preview + live-tune 林汐 -> Shot 08 预演视频 vs 已选成片 1:1!)
  // -> 04 素材 (Video Decompose + Curated Vault 5 categories + → 视频导演 spotlight)
  // =========================================================================
  {
    id: 'act-05-crtv',
    num: 5,
    code: 'CRTV',
    label: '03 视觉创作',
    en: 'SECTION 03 // CREATIVE STUDIO',
    startSec: 137.143,
    durationSec: 62.143,
    voUrl: '/tour/vo-05a.mp3',
    voDelaySec: 0.8,
    voDurationSec: 27.768,
    voClips: [
      { id: 'vo-05a', url: '/tour/vo-05a.mp3', atSec: 0.8, durationSec: 27.768, role: 'narrator' },
      { id: 'vo-05b', url: '/tour/vo-05b.mp3', atSec: 29.6, durationSec: 9.384, role: 'narrator' },
      { id: 'vo-05c', url: '/tour/vo-05c.mp3', atSec: 41.4, durationSec: 18.0, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 6.4,
        en: 'Back through the archive to Creative Studio: a promotional film for the National Maritime Museum of China.',
        zh: '再次穿过档案场，步入视觉创作台：真实商业项目《天津国家海洋博物馆宣传片》。',
        voice: 'narrator',
      },
      {
        atSec: 6.4,
        endSec: 12.6,
        en: 'End blind diffusion gacha—manage assets and build one-to-one 3D sets to slash video cost.',
        zh: '告别盲目抽卡式 AI 生视频——以资产管理与 1:1 实景三维搭景大幅压低成片试错成本。',
        voice: 'narrator',
      },
      {
        atSec: 12.6,
        endSec: 17.8,
        en: 'Brief your companion in World, scout halls with a swarm, and lock beats in Script.',
        zh: '在 01 世界向解语花交代设定、派群研采景，并在 02 正文锁定结构化剧本节拍。',
        voice: 'narrator',
      },
      {
        atSec: 17.8,
        endSec: 28.6,
        en: 'On the 3D Storyboard, orbit real Blender architecture live. In Shot Six, preview Lin Xi, live-tune her heading, and re-preview on set.',
        zh: '进入 03 分镜实时环绕 1:1 Blender 真实展厅；选中镜 06 预演林汐走位、现场精调朝向并即时复看。',
        voice: 'narrator',
      },
      {
        atSec: 29.6,
        endSec: 39.0,
        en: 'Watch Shot Eight: first the 3D pre-vis video—now cut straight to the final rendered film. Exact one-to-one framing, zero lottery.',
        zh: '看镜 08 对比：先看三维预演视频——再无缝切换至已选成片，构图与调度 1:1 精准对应，告别抽卡。',
        voice: 'narrator',
      },
      {
        atSec: 41.4,
        endSec: 52.2,
        en: "Inside the curated Creative Vault, decompose any clip into reusable craft—characters, scenes, camera moves, twenty-four-frame acting beats, and motions like Lin Xi's museum walk.",
        zh: '走进精选 04 素材库：一键拆解参考视频，沉淀人物、场景、运镜、24 帧表演节拍与「林汐·展厅漫步仰望」等动作资产。',
        voice: 'narrator',
      },
      {
        atSec: 52.2,
        endSec: 59.4,
        en: 'One click sends them straight to Video Director: your character, your scene, their camera and performance.',
        zh: '点一下「→ 视频导演」一键带回分镜：你的人物、你的场景，复用大师的运镜与表演。',
        voice: 'narrator',
      },
    ],
    cues: [
      // 0.0s – 5.2s: 3D ArchiveField inter-lab jump CURR -> CRTV (`天津国家海洋博物馆宣传片`)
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
          fieldDwellMs: 1150,
        },
      },

      // `01 世界`: simulated typing into `解语花` + spotlight halls + `派群研采景` panel peek
      {
        atSec: 6.2,
        action: {
          type: 'type-input',
          selector: 'aside.cr-shell-dock form.ad-input textarea',
          text: '锁定国家海洋博物馆 1:1 三维展厅尺度与林汐造型资产，拒绝盲目抽卡生视频。',
          durationMs: 2400,
          beaconLabel: '解语花 · 1:1 WORLD BRIEF',
        },
      },
      {
        atSec: 9.2,
        action: {
          type: 'spotlight',
          selector: '.cw-wall-grid',
          beaconLabel: '1:1 BLENDER EXHIBITION HALLS',
          durationMs: 1800,
          sfx: 'click',
        },
      },
      {
        atSec: 11.4,
        action: {
          type: 'click-button',
          text: '派群研采景',
          scope: '.cw-wall-sec',
          beaconLabel: 'SWARM SCOUT PANEL',
          sfx: 'click',
        },
      },

      // `02 正文`: structured script beat
      {
        atSec: 13.8,
        action: { type: 'click-tab', label: '正文', beaconLabel: '02 STRUCTURED SCRIPT' },
      },
      {
        atSec: 14.8,
        action: { type: 'scroll-panel', selector: '.nv-ms', toRatio: 0.42, durationMs: 1800 },
      },

      // `03 分镜`: live 3D Blender orbit -> Shot 06 preview & live-tune -> Shot 08 dual MP4 comparison!
      {
        atSec: 17.0,
        action: { type: 'click-tab', label: '分镜', beaconLabel: '03 LIVE 3D STAGE' },
      },
      {
        atSec: 18.6,
        action: {
          type: 'orbit-3d',
          selector: '.lv-canvas',
          dx: 255,
          dy: -38,
          durationMs: 2600,
          beaconLabel: '1:1 BLENDER 3D ARCHITECTURE',
        },
      },
      {
        atSec: 21.8,
        action: { type: 'select-shot', shotNumber: 6, beaconLabel: 'SHOT 06 · 中华海洋文明展厅' },
      },
      {
        atSec: 23.0,
        action: {
          type: 'operate-character',
          previewFirstMs: 1200,
          durationMs: 3600,
          deltaDeg: 38,
          beaconLabel: 'SHOT 06 · PREVIEW & TUNE 林汐',
        },
      },
      {
        atSec: 29.2,
        action: { type: 'select-shot', shotNumber: 8, beaconLabel: 'SHOT 08 · 发现之旅展厅' },
      },
      // Shot 08: 1-to-1 comparison of `预演视频` (~4.5s) -> `已选成片` (~4.5s) with smooth BGM duck!
      {
        atSec: 30.6,
        action: { type: 'audio-duck', gain: 0.22, fadeMs: 260 },
      },
      {
        atSec: 30.6,
        action: {
          type: 'crtv-stage-mode',
          mode: 'preview-video',
          playMs: 4500,
          muted: true,
          duckGain: 0.22,
          beaconLabel: 'SHOT 08 · 预演视频 (3D PRE-VIS)',
        },
      },
      {
        atSec: 35.5,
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
        atSec: 40.4,
        action: { type: 'audio-duck', gain: null, fadeMs: 300 },
      },

      // `04 素材` (Cleaned Curated Vault): Video Decompose peek + 5 categories + `→ 视频导演` spotlight
      {
        atSec: 41.2,
        action: { type: 'click-tab', label: '素材', beaconLabel: '04 CURATED VAULT' },
      },
      {
        atSec: 42.6,
        action: {
          type: 'click',
          selector: 'button.vt-decomp-toggle',
          beaconLabel: '视频拆解 · VIDEO DECOMPOSE',
          sfx: 'click',
        },
      },
      {
        atSec: 44.8,
        action: {
          type: 'click',
          selector: 'button.vt-decomp-toggle',
          sfx: 'click',
        },
      },
      {
        atSec: 45.6,
        action: {
          type: 'inspect-vault',
          category: 'character',
          titleMatch: '蓝西装礼帽男子',
          beaconLabel: 'VAULT · 人物 CHARACTER',
        },
      },
      {
        atSec: 48.2,
        action: {
          type: 'inspect-vault',
          category: 'scene',
          titleMatch: '水上科幻拱门通道',
          beaconLabel: 'VAULT · 场景 SCENE',
        },
      },
      {
        atSec: 50.8,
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
        atSec: 56.6,
        action: {
          type: 'inspect-vault',
          category: 'motion',
          titleMatch: '林汐·展厅漫步仰望',
          beaconLabel: 'VAULT · 动作 林汐漫步',
        },
      },
      {
        atSec: 58.6,
        action: {
          type: 'spotlight',
          selector: 'aside.vt-right .vt-foot .vt-carry button',
          textMatch: '视频导演',
          beaconLabel: '→ 视频导演 · ONE-CLICK BRING-BACK',
          durationMs: 2600,
          sfx: 'extract',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 06 · EXPL — EXPLORATION STUDIO (199.286s – 248.571s | 23.0 bars)
  // 3D ArchiveField transit (CRTV -> EXPL 星海广场 · 12月16日)
  // -> 01 计划 (旅拍搭档 typing + Xiaohongshu refs)
  // -> 02 机位 (Stop 0 REAL 3D Whitebox: sun time bright<->dark + 机位视角 + 转向/俯仰)
  // -> 03 现场 (准备离线使用 spotlight + capture notes)
  // -> 04 回顾 (staged photo gallery + plan vs actual + travelogue)
  // -> 01 计划 ▶ 预演 (~9s coastal flythrough w/ ~5.5s soaring pure music swell!)
  // =========================================================================
  {
    id: 'act-06-expl',
    num: 6,
    code: 'EXPL',
    label: '04 规划探索',
    en: 'SECTION 04 // EXPLORATION STUDIO',
    startSec: 199.286,
    durationSec: 49.285,
    voUrl: '/tour/vo-06a.mp3',
    voDelaySec: 0.8,
    voDurationSec: 23.352,
    voClips: [
      { id: 'vo-06a', url: '/tour/vo-06a.mp3', atSec: 0.8, durationSec: 23.352, role: 'narrator' },
      { id: 'vo-06b', url: '/tour/vo-06b.mp3', atSec: 26.8, durationSec: 16.248, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 6.4,
        en: 'Across the archive to Exploration Studio: a real winter coastal shoot in Dalian.',
        zh: '跨越档案场，步入规划探索台：一份真实大连冬日海岸旅拍案卷「星海广场 · 12月16日」。',
        voice: 'narrator',
      },
      {
        atSec: 6.4,
        endSec: 12.6,
        en: 'Ask your Travel Companion to search Xiaohongshu for vantage points and wind-sheltered routes.',
        zh: '向右侧旅拍搭档交代想法，自动检索小红书同款机位与冬日避风路线。',
        voice: 'narrator',
      },
      {
        atSec: 12.6,
        endSec: 24.2,
        en: 'In Spots, open the real 3D building whitebox: sweep the sun from morning brightness to golden hour and dusk, drop into camera view, and dial yaw and pitch to frame the coastline before you pack a lens.',
        zh: '进入 02 机位打开实景三维白模：拖动太阳时间轴观察明暗光影变化，切入机位视角精调转向与俯仰，出发前就先定好构图。',
        voice: 'narrator',
      },
      {
        atSec: 26.8,
        endSec: 32.0,
        en: 'Carry the offline kit on your phone to shoot and log notes on site.',
        zh: '在 03 现场将离线勘景包带到手机端，实地拍摄并随手记录机位笔记。',
        voice: 'narrator',
      },
      {
        atSec: 32.0,
        endSec: 38.6,
        en: 'Back home, Review brings together your photographs, plan-versus-actual timeline, and illustrated travelogue.',
        zh: '归来后在 04 回顾汇总成片画廊、计划与实际对比时间线及图文游记。',
        voice: 'narrator',
      },
      {
        atSec: 38.6,
        endSec: 43.1,
        en: 'Finally, launch Live Rehearsal—and fly the entire shoreline before dawn.',
        zh: '最后回到计划点击「▶ 预演」，在黎明出发前沿海岸线飞越全部机位。',
        voice: 'narrator',
      },
    ],
    cues: [
      // 0.0s – 5.2s: 3D ArchiveField inter-lab jump CRTV -> EXPL (`星海广场 · 12月16日`)
      {
        atSec: 0.0,
        action: {
          type: 'archive-transit',
          fromStudio: 'creative',
          fromKey: 'crtvMuseum',
          toStudio: 'exploration',
          toKey: 'explDalian',
          cassetteLabel: 'EXPL · 星海广场 12月16日',
          fieldDwellMs: 1150,
        },
      },

      // `01 计划`: simulated typing into `旅拍搭档` + select Stop 0 + spotlight Xiaohongshu refs
      {
        atSec: 6.2,
        action: {
          type: 'type-input',
          selector: '.exl-dock .ad-input textarea',
          text: '想去大连冬日旅拍，去小红书搜机位与避风路线',
          durationMs: 2200,
          beaconLabel: '旅拍搭档 · XIAOHONGSHU',
        },
      },
      {
        atSec: 9.2,
        action: {
          type: 'click-tour',
          target: 'expl-stop-0',
          fallbackSelector: '.ex-list button',
          beaconLabel: 'STOP 0 · 星海公园 6、7号机位',
          sfx: 'click',
        },
      },
      {
        atSec: 10.8,
        action: {
          type: 'spotlight',
          selector: '.exl-aside-gallery, .ex-list',
          beaconLabel: '34 XIAOHONGSHU REFS',
          durationMs: 1800,
        },
      },

      // `02 机位` + REAL 3D 白模 (`WhiteModel`: sun bright<->dark + 机位视角 + 转向/俯仰)
      {
        atSec: 12.8,
        action: { type: 'click-tab', label: '机位', beaconLabel: '02 机位 · 3D WHITEBOX' },
      },
      {
        atSec: 13.8,
        action: {
          type: 'expl-whitebox-demo',
          timeWaypoints: [420, 720, 985, 1050, 965],
          timeSweepMs: 4800,
          yawFrom: 15,
          yawTo: 135,
          pitchWaypoints: [0, 14, 6],
          cameraSweepMs: 4400,
          beaconLabel: '3D WHITEBOX · SUN & POV',
        },
      },

      // `03 现场`: spotlight `准备离线使用` (do NOT click in dev mode!) & capture notes
      {
        atSec: 26.6,
        action: { type: 'click-tab', label: '现场', beaconLabel: '03 FIELD KIT' },
      },
      {
        atSec: 27.8,
        action: {
          type: 'spotlight',
          selector: '.exf-prep',
          beaconLabel: '准备离线使用 · PHONE KIT',
          durationMs: 1800,
          sfx: 'click',
        },
      },
      {
        atSec: 29.8,
        action: {
          type: 'spotlight',
          selector: '.exf-records, .exf-note',
          beaconLabel: 'ON-SITE CAPTURE NOTES',
          durationMs: 1600,
        },
      },

      // `04 回顾`: scroll staged photo gallery, comparison table & reflection travelogue
      {
        atSec: 31.8,
        action: { type: 'click-tab', label: '回顾', beaconLabel: '04 REVIEW & TRAVELOGUE' },
      },
      {
        atSec: 32.8,
        action: { type: 'scroll-panel', selector: '.exr-body', toRatio: 0.48, durationMs: 2400 },
      },
      {
        atSec: 35.4,
        action: { type: 'scroll-panel', selector: '.exr-body', toRatio: 0.96, durationMs: 2400 },
      },

      // Back to `01 计划` -> `▶ 预演` (~9s live coastal flythrough + pure music swell!)
      {
        atSec: 38.4,
        action: { type: 'click-tab', label: '计划', beaconLabel: '01 PLAN · FLYTHROUGH' },
      },
      {
        atSec: 39.4,
        action: {
          type: 'click-tour',
          target: 'expl-rehearse',
          fallbackSelector: '.exl-rehearse-trigger',
          beaconLabel: '▶ LIVE COASTAL REHEARSAL',
          sfx: 'extract',
        },
      },
      {
        atSec: 48.4,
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
  // ACT 07 · ENGR — ENGINEERING PLATFORM (248.571s – 306.429s | 27.0 bars)
  // 3D ArchiveField transit (EXPL -> ENGR 智慧文旅多仓平台)
  // -> 01 地图 (26-repo hover call-chain sweep + 02 架构讲解视频 MP4 + 04 CODEGRAPH + 05 系统铁律)
  // -> 02 拍板 (simulated UI fix + visual screenshot preview -> real CHG-013 & DSH 主控)
  // -> 03 落地 (active TSK-231)
  // -> 04 验收 (LIVE natural-language automated browser test inside logged-in admin console!)
  // =========================================================================
  {
    id: 'act-07-engr',
    num: 7,
    code: 'ENGR',
    label: '05 工程开发',
    en: 'SECTION 05 // ENGINEERING PLATFORM',
    startSec: 248.571,
    durationSec: 57.858,
    voUrl: '/tour/vo-07a.mp3',
    voDelaySec: 0.8,
    voDurationSec: 12.744,
    voClips: [
      { id: 'vo-07a', url: '/tour/vo-07a.mp3', atSec: 0.8, durationSec: 12.744, role: 'narrator' },
      // 4.256s live explainer-video window (13.544s -> 17.800s) for `02 架构讲解视频`!
      { id: 'vo-07b', url: '/tour/vo-07b.mp3', atSec: 17.8, durationSec: 16.824, role: 'narrator' },
      { id: 'vo-07c', url: '/tour/vo-07c.mp3', atSec: 39.2, durationSec: 16.224, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 6.4,
        en: 'Final archive transit: Engineering Platform, built for multi-repository production.',
        zh: '最后一程档案跳转：工程开发平台，专为真实多仓软件生产打造。',
        voice: 'narrator',
      },
      {
        atSec: 6.4,
        endSec: 13.6,
        en: 'Across twenty-six live repos, sweep the Architecture Map to light up call chains—and play the architecture explainer.',
        zh: '横跨 26 座真实代码仓，扫过全景架构图即时点亮跨仓调用链路，并播放自动生成的架构讲解视频。',
        voice: 'narrator',
      },
      // 13.6s -> 17.8s: clean window for real `02 架构讲解视频` playback
      {
        atSec: 17.8,
        endSec: 24.0,
        en: 'Drill into live AST dependencies in CodeGraph and enforce nineteen system Iron Laws.',
        zh: '深入 04 CODEGRAPH 检视跨仓 AST 依赖，并由 05 系统铁律守护 19 条工程红线。',
        voice: 'narrator',
      },
      {
        atSec: 24.0,
        endSec: 34.7,
        en: 'In Plan, report a UI bug and attach a real screenshot—DSH Lead diagnoses Change zero thirteen, plans the fix, and drives task TSK two thirty-one cleanly through Build.',
        zh: '在 02 拍板描述界面缺陷并贴上实机截图，DSH 主控定位 CHG-013 根因与方案，驱动 TSK-231 顺畅推进 03 落地。',
        voice: 'narrator',
      },
      {
        atSec: 39.2,
        endSec: 50.8,
        en: 'Now watch Verify. Write tests in plain natural language—ReinLab logs into the live admin console automatically, drives the real browser with spotlight telemetry, captures live traffic, and seals a green pass.',
        zh: '直击 04 验收：用自然语言编写验收用例——系统自动登录真实管理后台、实机驱动浏览器并点亮步骤遥测、抓取真实接口流量，落盘绿色「通过」。',
        voice: 'narrator',
      },
      {
        atSec: 50.8,
        endSec: 55.5,
        en: 'Five labs, one operating system.',
        zh: '五座实验室，同一套操作系统。',
        voice: 'narrator',
      },
    ],
    cues: [
      // 0.0s – 5.2s: 3D ArchiveField inter-lab jump EXPL -> ENGR (`智慧文旅多仓平台`)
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
          fieldDwellMs: 1150,
        },
      },

      // `01 地图`: hover call-chain sweep across 01 SURF -> 02 GATE -> 03 CORE -> 04 DATA + drawer peek
      {
        atSec: 6.4,
        action: {
          type: 'engr-arch-sweep',
          durationMs: 5200,
          inspectNodeDrawerMs: 1400,
          beaconLabel: '26 REPOS · CALL-CHAIN SWEEP',
        },
      },

      // `02 架构讲解视频`: play real MP4 for ~3.4s with clean VO silence + smooth BGM duck!
      {
        atSec: 13.8,
        action: { type: 'audio-duck', gain: 0.18, fadeMs: 240 },
      },
      {
        atSec: 13.8,
        action: {
          type: 'engr-play-video',
          playMs: 3400,
          duckGain: 0.18,
          beaconLabel: '02 架构讲解视频 · LIVE MP4',
        },
      },
      {
        atSec: 17.5,
        action: { type: 'audio-duck', gain: null, fadeMs: 280 },
      },

      // Quick inspection of `04 CODEGRAPH` & `05 系统铁律`
      {
        atSec: 17.8,
        action: {
          type: 'click-tab',
          label: 'CODEGRAPH',
          scope: '.enlive-subtabs',
          beaconLabel: '04 CODEGRAPH · 156 AST NODES',
        },
      },
      {
        atSec: 21.0,
        action: {
          type: 'click-tab',
          label: '系统铁律',
          scope: '.enlive-subtabs',
          beaconLabel: '05 系统铁律 · 19 IRON LAWS',
        },
      },

      // `02 拍板` + `DSH 主控` (non-destructive composer + screenshot preview -> real CHG-013 & DSH transcript)
      {
        atSec: 24.0,
        action: { type: 'click-tab', label: '拍板', beaconLabel: '02 拍板 · SPEC & SCREENSHOT' },
      },
      {
        atSec: 25.0,
        action: {
          type: 'engr-plan-demo',
          draftText: '商品发布页右侧表单在 1440px 视口出界，附实机截图请定位样式根因并推测试服验收。',
          previewAssetUrl: '/engr-api/projects/eng2_d2fecb68/assets/chg-013-mxsqqe83.png',
          changeId: 'CHG-013',
          composeMs: 3600,
          inspectChangeMs: 4200,
          beaconLabel: 'CHG-013 · DSH 主控',
        },
      },

      // `03 落地`: active `TSK-231` flowing from execution to verification
      {
        atSec: 33.8,
        action: { type: 'click-tab', label: '落地', beaconLabel: '03 落地 · TSK-231' },
      },
      {
        atSec: 35.0,
        action: {
          type: 'spotlight',
          selector: '.enlive-kanban, .enlive-task-card, .enlive-card',
          beaconLabel: 'TSK-231 · BUILD → VERIFY',
          durationMs: 3000,
          sfx: 'click',
        },
      },

      // `04 验收`: LIVE natural-language automated test inside logged-in admin console!
      {
        atSec: 38.6,
        action: { type: 'click-tab', label: '验收', beaconLabel: '04 验收 · LIVE AUTO-VERIFY' },
      },
      {
        atSec: 40.0,
        action: {
          type: 'engr-verify-run',
          surfaceId: 'admin',
          cardId: 'TC-TOUR-01',
          autoLogin: true,
          runDurationMs: 11500,
          beaconLabel: 'TC-TOUR-01 · LIVE AUTO-VERIFY',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 08 · OPEN JAW — 戛然而止半开口收尾 (306.429s – 322.500s | 7.5 bars)
  // Probes 06 AUTO & 07 DATA -> RGB Glitch -> Obsidian #080808 Wireframe ∞ + 440Hz Muffle
  // -> Unresolved Bar 150.0 Downbeat Cut (sfx: 'open-jaw-cut' @ 15.000s = 321.429s)!
  // =========================================================================
  {
    id: 'act-08-open-jaw',
    num: 8,
    code: 'OPEN JAW',
    label: '06·07 信号待续',
    en: 'SIGNAL SUSPENDED // 06 AUTO · 07 DATA',
    startSec: 306.429,
    durationSec: 16.071,
    voUrl: '/tour/vo-08a.mp3',
    voDelaySec: 0.3,
    voDurationSec: 5.952,
    voClips: [
      { id: 'vo-08a', url: '/tour/vo-08a.mp3', atSec: 0.3, durationSec: 5.952, role: 'narrator' },
      { id: 'vo-08b', url: '/tour/vo-08b.mp3', atSec: 6.9, durationSec: 8.04, role: 'security' },
    ],
    subtitles: [
      {
        atSec: 0.3,
        endSec: 6.25,
        en: 'Five laboratories online. Two more converging: Automation and Data.',
        zh: '五座实验室已上线。另有两座正在汇合：自动化与数据分析。',
        voice: 'narrator',
      },
      {
        atSec: 6.9,
        endSec: 11.4,
        en: 'SIGNAL SUSPENDED — Sector 06 Automation, Sector 07 Data.',
        zh: '信号暂悬——06 自动化部门、07 数据分析部门正在接入。',
        voice: 'security',
      },
      {
        atSec: 11.4,
        endSec: 15.0,
        en: 'NEXT CHAPTER PENDING...',
        zh: '下一章节，敬请待续……',
        voice: 'security',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'audio-duck', gain: null, fadeMs: 120 } },
      { atSec: 0.0, action: { type: 'lockdown', stage: 'probing', progress: 22 } },
      { atSec: 2.0, action: { type: 'lockdown', stage: 'probing', progress: 58 } },
      { atSec: 4.2, action: { type: 'lockdown', stage: 'probing', progress: 88 } },
      { atSec: 6.2, action: { type: 'sfx', kind: 'glitch' } },
      { atSec: 6.2, action: { type: 'lockdown', stage: 'glitch' } },
      { atSec: 6.7, action: { type: 'audio-muffle', muffled: true, durationSec: 0.35 } },
      { atSec: 6.7, action: { type: 'lockdown', stage: 'open-jaw' } },
      // Abrupt unresolved cliffhanger shear dead on Bar 150.0 downbeat (321.429s)
      { atSec: 15.0, action: { type: 'sfx', kind: 'open-jaw-cut' } },
    ],
  },
];

export const TOUR_TOTAL_SEC: number = Number(
  (TOUR_ACTS[TOUR_ACTS.length - 1].startSec + TOUR_ACTS[TOUR_ACTS.length - 1].durationSec).toFixed(3),
);

export const TOUR_ALL_VO_URLS: readonly string[] = TOUR_ACTS.flatMap((act) =>
  act.voClips.map((clip) => clip.url),
);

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

/** Resolve the active bilingual subtitle line for an act at `localSec`, or null between lines. */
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

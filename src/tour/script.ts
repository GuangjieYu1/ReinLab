/**
 * ReinLab Cinematic Walkthrough v3 — 8-Act Promo Film Script & 112 BPM Beat-Locked Timeline
 *
 * All VO durations are measured from the generated neural audio in `public/tour/`
 * (see `public/tour/manifest.json`). Total runtime: 238.929s (111.5 bars @ 112 BPM, ~3m 59s),
 * ending on an unresolved Open-Jaw cliffhanger (`act-08-open-jaw`) so future `AUTO` and `DATA`
 * acts can splice cleanly into `TOUR_ACTS` before the closing hook.
 */

import type { LockdownStage } from './tourStore';

export const TOUR_BPM = 112;
export const TOUR_BEAT_SEC = 60 / TOUR_BPM;
export const TOUR_BAR_SEC = TOUR_BEAT_SEC * 4;
export const TOUR_BGM_URL = '/tour/bgm.mp3';
export const TOUR_SHOWCASE_IDS_URL = '/tour/showcase-ids.json';

export type TourVoiceRole = 'narrator' | 'security';
export type TourLockdownStage = LockdownStage | 'open-jaw';

export type TourShowcaseKey =
  | 'rschProposal'
  | 'rschAtpco'
  | 'currFeatured'
  | 'crtvMuseum'
  | 'explDalian'
  | 'engrTourism';

export type TourVaultCategory = 'motion' | 'performance' | 'camera';

export type TourSfxKind =
  | 'click'
  | 'key'
  | 'shutter'
  | 'extract'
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
  | { type: 'navigate'; search: string; sfx?: 'click' | 'shutter' | 'extract' }
  | {
      type: 'navigate-showcase';
      key: TourShowcaseKey;
      face?: string;
      sfx?: 'click' | 'shutter' | 'extract';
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
  | { type: 'operate-character'; durationMs?: number; deltaDeg?: number; beaconLabel?: string }
  | {
      type: 'inspect-vault';
      category: TourVaultCategory;
      titleMatch?: string;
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
      sfx?: 'click' | 'shutter' | 'extract';
    }
  | {
      type: 'replay';
      bench: 'curriculum' | 'research' | 'exploration' | 'creative';
      beaconLabel?: string;
      beaconSelector?: string;
      sfx?: 'click' | 'shutter' | 'extract';
    }
  | {
      type: 'click-tour';
      target: string;
      fallbackLabel?: string;
      fallbackSelector?: string;
      beaconLabel?: string;
      sfx?: 'click' | 'shutter' | 'extract';
      skipIfSelected?: boolean;
    }
  | { type: 'click-tab'; label: string; beaconLabel?: string; skipIfSelected?: boolean }
  | {
      type: 'click-button';
      text: string;
      scope?: string;
      beaconLabel?: string;
      sfx?: 'click' | 'shutter';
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
  /** Absolute timeline start time in seconds. */
  startSec: number;
  /** Exact act duration in seconds (aligned to 112 BPM half-bar / bar grid). */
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
  // ACT 01 · ACCESS (0.000s – 16.071s | 7.5 bars)
  // =========================================================================
  {
    id: 'act-01-access',
    num: 1,
    code: 'ACCESS',
    label: '身份接入',
    en: 'OS BOOT // CREDENTIAL ACCESS',
    startSec: 0.0,
    durationSec: 16.071,
    voUrl: '/tour/vo-01.mp3',
    voDelaySec: 1.0,
    voDurationSec: 14.592,
    voClips: [
      { id: 'vo-01', url: '/tour/vo-01.mp3', atSec: 1.0, durationSec: 14.592, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 1.0,
        endSec: 7.4,
        en: 'Welcome to ReinLab LLC. ReinLab is a personal AI research and creation operating system—',
        zh: '欢迎来到 ReinLab LLC。ReinLab 是一套面向个人的 AI 研究与创作操作系统——',
        voice: 'narrator',
      },
      {
        atSec: 7.4,
        endSec: 15.6,
        en: 'where intelligence works inside specialized laboratories, bound by one archive, one memory, and one disciplined craft.',
        zh: '让智能驻留于各司其职的专业实验室之中，由同一档案库、同一套记忆与克制精密的工艺紧密联结。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'lockdown', stage: 'boot' } },
      { atSec: 0.15, action: { type: 'navigate', search: '?preview=login' } },
      { atSec: 2.1, action: { type: 'lockdown', stage: 'none' } },
      {
        atSec: 3.3,
        action: { type: 'login-type', field: 'identity', value: 'JakeMiler', durationMs: 1150 },
      },
      {
        atSec: 5.3,
        action: { type: 'login-type', field: 'key', value: 'RHINE-SHOWCASE', durationMs: 900 },
      },
      { atSec: 7.5, action: { type: 'login-submit' } },
      {
        atSec: 10.6,
        action: { type: 'navigate', search: '?preview=entry&design=mobius', sfx: 'extract' },
      },
    ],
  },

  // =========================================================================
  // ACT 02 · ARCHIVE (16.071s – 32.143s | 7.5 bars)
  // =========================================================================
  {
    id: 'act-02-archive',
    num: 2,
    code: 'ARCHIVE',
    label: '莫比乌斯档案',
    en: 'MÖBIUS SELECTOR // 3D ARCHIVE FIELD',
    startSec: 16.071,
    durationSec: 16.072,
    voUrl: '/tour/vo-02.mp3',
    voDelaySec: 0.8,
    voDurationSec: 14.616,
    voClips: [
      { id: 'vo-02', url: '/tour/vo-02.mp3', atSec: 0.8, durationSec: 14.616, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 7.4,
        en: 'Every mission begins at the Möbius selector. Orbit across seven laboratories, lock onto Research,',
        zh: '每一项任务都始于莫比乌斯选择器。在七座实验室之间环轨巡航，锁定实验研究台，',
        voice: 'narrator',
      },
      {
        atSec: 7.4,
        endSec: 15.5,
        en: 'step into the three-dimensional archive field—extract dossier X—013, and descend straight into live execution.',
        zh: '步入三维档案场，抽取编号 X—013 案卷，径直切入实时执行界面。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'navigate', search: '?preview=entry&design=mobius' } },
      // Index 0 = CURR -> +2 = ENGR -> -1 = RSCH (index 1)
      { atSec: 1.4, action: { type: 'key', key: 'ArrowRight', repeat: 2, intervalMs: 850 } },
      { atSec: 3.5, action: { type: 'key', key: 'ArrowLeft', repeat: 1, intervalMs: 650 } },
      {
        atSec: 5.4,
        action: {
          type: 'navigate',
          search: '?preview=files&studio=research&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      { atSec: 7.8, action: { type: 'key', key: 'ArrowDown', repeat: 1, intervalMs: 550 } },
      { atSec: 8.9, action: { type: 'key', key: 'ArrowUp', repeat: 1, intervalMs: 550 } },
      {
        atSec: 10.2,
        action: { type: 'click', selector: '.fx-access', beaconLabel: 'EXTRACT X—013', sfx: 'extract' },
      },
      {
        atSec: 13.6,
        action: { type: 'click', selector: '.fp-go', beaconLabel: 'ENTER RSCH', sfx: 'shutter' },
      },
    ],
  },

  // =========================================================================
  // ACT 03 · RSCH — RESEARCH LABORATORY (32.143s – 75.000s | 20.0 bars)
  // Two Real Flagship Cases:
  //   Part A: 未成年人网络游戏防沉迷政策提案选题 (Master Deliverable -> Export -> Swarm -> Board -> Vault)
  //   Part B: ATPCO 国际运价与规则引擎 (Swarm Roster -> Live 02 通信 Bus -> Board -> Vault)
  // =========================================================================
  {
    id: 'act-03-rsch',
    num: 3,
    code: 'RSCH',
    label: '01 实验研究',
    en: 'SECTION 01 // RESEARCH LABORATORY',
    startSec: 32.143,
    durationSec: 42.857,
    voUrl: '/tour/vo-03a.mp3',
    voDelaySec: 0.8,
    voDurationSec: 18.408,
    voClips: [
      { id: 'vo-03a', url: '/tour/vo-03a.mp3', atSec: 0.8, durationSec: 18.408, role: 'narrator' },
      { id: 'vo-03b', url: '/tour/vo-03b.mp3', atSec: 21.0, durationSec: 19.584, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 10.4,
        en: 'Laboratory one: Research. Watch a real policy inquiry—youth gaming regulation—compile into a publication-grade Master Deliverable, ready to refine and export.',
        zh: '第一实验室：实验研究台。看一份真实政策课题「未成年人网络游戏防沉迷提案」如何整编为出版级定稿报告，随时修订与一键导出。',
        voice: 'narrator',
      },
      {
        atSec: 10.4,
        endSec: 19.3,
        en: 'Step behind the manuscript into the Swarm that forged it, every claim anchored to the Evidence Vault and review board.',
        zh: '退回成品幕后，直击锻造它的多智能体群研现场——每条论断皆直连证据库与复核留言板。',
        voice: 'narrator',
      },
      {
        atSec: 21.0,
        endSec: 31.4,
        en: 'Now switch to a live cross-bench delegation: building a university-grade syllabus on global airline fare engines. On the left, a full specialist team—Lead, Researchers, Critic, and Verifier.',
        zh: '切换至跨台真实委托「ATPCO 国际运价与规则引擎」大学级课程建库。左侧是完整专家编队：主控、研究员、批评者与核验官。',
        voice: 'narrator',
      },
      {
        atSec: 31.4,
        endSec: 40.7,
        en: 'Inside the Communication Bus, watch agents debate and verify every source before it reaches the Vault.',
        zh: '进入实时通信总线，看智能体之间公开交锋、质疑假设并逐条核验信源，方准写入证据库。',
        voice: 'narrator',
      },
    ],
    cues: [
      // Part A: Policy Proposal Master Deliverable -> Toolbar & Export -> Swarm -> Board -> Vault
      {
        atSec: 0.0,
        action: { type: 'navigate-showcase', key: 'rschProposal', face: 'master', sfx: 'shutter' },
      },
      {
        atSec: 2.2,
        action: { type: 'scroll-panel', selector: '.rc-master-scroll', toRatio: 0.36, durationMs: 3000 },
      },
      {
        atSec: 5.8,
        action: {
          type: 'click',
          selector: '.rc-ed-mini-btn',
          beaconLabel: 'PUBLISH TOOLBAR',
          sfx: 'click',
        },
      },
      {
        atSec: 7.4,
        action: {
          type: 'click-button',
          text: '导出',
          scope: '.rc-master-bar',
          beaconLabel: 'EXPORT DOCX / ZIP',
          sfx: 'click',
        },
      },
      {
        atSec: 10.6,
        action: {
          type: 'click-tour',
          target: 'rsch-swarm',
          fallbackLabel: '群研',
          beaconLabel: '02 SWARM',
          sfx: 'shutter',
        },
      },
      {
        atSec: 13.8,
        action: { type: 'click-tab', label: '留言板', beaconLabel: '03 REVIEW BOARD' },
      },
      {
        atSec: 16.4,
        action: {
          type: 'click-tour',
          target: 'rsch-vault',
          fallbackLabel: '证据库',
          beaconLabel: '03 EVIDENCE VAULT',
          sfx: 'shutter',
        },
      },
      {
        atSec: 17.6,
        action: { type: 'scroll-panel', selector: '.rc-vault-scroll', toRatio: 0.38, durationMs: 1800 },
      },

      // Part B: ATPCO Cross-Bench Delegation -> Swarm Roster -> Live 02 通信 Bus -> Board -> Vault
      {
        atSec: 20.2,
        action: { type: 'navigate-showcase', key: 'rschAtpco', face: 'swarm', sfx: 'extract' },
      },
      {
        atSec: 25.0,
        action: { type: 'click-tab', label: '通信', beaconLabel: '02 LIVE BUS' },
      },
      {
        atSec: 26.6,
        action: { type: 'scroll-panel', selector: '.sw-log ol', toRatio: 0.45, durationMs: 4200 },
      },
      {
        atSec: 31.4,
        action: { type: 'scroll-panel', selector: '.sw-log ol', toRatio: 0.88, durationMs: 3600 },
      },
      {
        atSec: 35.8,
        action: { type: 'click-tab', label: '留言板', beaconLabel: '03 BOARD' },
      },
      {
        atSec: 38.6,
        action: {
          type: 'click-tour',
          target: 'rsch-vault',
          fallbackLabel: '证据库',
          beaconLabel: '03 EVIDENCE VAULT',
          sfx: 'shutter',
        },
      },
      {
        atSec: 39.8,
        action: { type: 'scroll-panel', selector: '.rc-vault-scroll', toRatio: 0.42, durationMs: 2000 },
      },
    ],
  },

  // =========================================================================
  // ACT 04 · CURR — CURRICULUM STUDIO (75.000s – 109.286s | 16.0 bars)
  // 6-Course Shelf (Canonical + Niche/Ancient) + Ancient Sumerian 01->02->03->04->05
  // =========================================================================
  {
    id: 'act-04-curr',
    num: 4,
    code: 'CURR',
    label: '02 学科课程',
    en: 'SECTION 02 // CURRICULUM STUDIO',
    startSec: 75.0,
    durationSec: 34.286,
    voUrl: '/tour/vo-04a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 16.848,
    voClips: [
      { id: 'vo-04a', url: '/tour/vo-04a.mp3', atSec: 0.6, durationSec: 16.848, role: 'narrator' },
      { id: 'vo-04b', url: '/tour/vo-04b.mp3', atSec: 18.1, durationSec: 15.144, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 11.4,
        en: 'Laboratory two: Curriculum Studio. Open the archive shelf: Probability, Macroeconomics, Molecular Biology, Quantitative Trading, airline fare rules, and Ancient Sumerian.',
        zh: '第二实验室：学科课程台。展开六门真实课程架：数理统计、宏观经济、分子细胞生物，与量化交易、ATPCO 国际运价、古苏美尔语并列。',
        voice: 'narrator',
      },
      {
        atSec: 11.4,
        endSec: 17.6,
        en: 'Standard degrees or rare niche mastery—ReinLab builds both.',
        zh: '无论是大学经典学科，还是冷门专精领域与失传古语——ReinLab 都能系统建课。',
        voice: 'narrator',
      },
      {
        atSec: 18.1,
        endSec: 26.2,
        en: 'Step inside Ancient Sumerian. Lock the syllabus contract, dispatch a swarm to gather verified textbooks, chart dependencies on a live Skill Map,',
        zh: '走进《古苏美尔语》全流程：锁定学习契约、派发群研核验藏书、在技能地图中排布知识依赖，',
        voice: 'narrator',
      },
      {
        atSec: 26.2,
        endSec: 33.4,
        en: 'enter Deep Learning inside an interactive classroom, and prove true mastery at the Exam Gate.',
        zh: '步入互动式深度学习课堂，并在考场门禁中完成真正的掌握度验证。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: { type: 'navigate-showcase', key: 'currFeatured', sfx: 'shutter' },
      },
      {
        atSec: 2.4,
        action: { type: 'open-dossier-menu', beaconLabel: '06 COURSES SHELF' },
      },
      { atSec: 17.2, action: { type: 'close-dossier-menu' } },
      {
        atSec: 18.0,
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
        atSec: 20.8,
        action: {
          type: 'click-tour',
          target: 'curr-step02',
          fallbackLabel: '群研与藏书',
          beaconLabel: '02 SCOUT & BOOKS',
          sfx: 'shutter',
        },
      },
      {
        atSec: 24.2,
        action: {
          type: 'click-tour',
          target: 'curr-step03',
          fallbackLabel: '技能地图',
          beaconLabel: '03 SKILL MAP',
          sfx: 'shutter',
        },
      },
      {
        atSec: 27.6,
        action: {
          type: 'click-tour',
          target: 'curr-step04',
          fallbackLabel: '深度学习',
          beaconLabel: '04 DEEP LEARN',
          sfx: 'shutter',
        },
      },
      {
        atSec: 31.0,
        action: {
          type: 'click',
          selector: '#curr-open-exam',
          beaconLabel: '05 EXAM GATE',
          sfx: 'click',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 05 · CRTV — CREATIVE STUDIO (109.286s – 156.429s | 22.0 bars)
  // 天津国家海洋博物馆宣传片 — Live 3D Orbit + Shot 6 Lin Xi + Shot 8 Live Pose + 04 Vault
  // =========================================================================
  {
    id: 'act-05-crtv',
    num: 5,
    code: 'CRTV',
    label: '03 视觉创作',
    en: 'SECTION 03 // CREATIVE STUDIO',
    startSec: 109.286,
    durationSec: 47.143,
    voUrl: '/tour/vo-05a.mp3',
    voDelaySec: 0.8,
    voDurationSec: 25.608,
    voClips: [
      { id: 'vo-05a', url: '/tour/vo-05a.mp3', atSec: 0.8, durationSec: 25.608, role: 'narrator' },
      { id: 'vo-05b', url: '/tour/vo-05b.mp3', atSec: 28.8, durationSec: 16.032, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 9.8,
        en: 'Laboratory three: Creative Studio. We open a real production: a promotional film for the National Maritime Museum of China. Anchor measured scale in World, shape beats in Script,',
        zh: '第三实验室：视觉创作台。打开真实制作项目《天津国家海洋博物馆宣传片》：在世界观中锁定展厅实测尺度，在正文中打磨剧本节拍，',
        voice: 'narrator',
      },
      {
        atSec: 9.8,
        endSec: 18.2,
        en: 'then step onto a live 3D Storyboard stage. Grab the museum model and orbit the halls in real time—',
        zh: '随后踏入实时三维分镜舞台——直接抓取展厅白模自由环绕检视空间结构，',
        voice: 'narrator',
      },
      {
        atSec: 18.2,
        endSec: 26.5,
        en: 'inspect Shot Six as Lin Xi walks the Maritime Hall, then jump to Shot Eight and pose her directly on set.',
        zh: '检视第六镜「林汐」漫步中华海洋文明展厅的调度路线，再切至第八镜，像导演一样现场实时精调角色朝向与站位。',
        voice: 'narrator',
      },
      {
        atSec: 28.8,
        endSec: 36.8,
        en: 'Inside the Creative Vault, cinema craft becomes modular intelligence. ReinLab decomposes motion, acting performance, and camera choreography',
        zh: '步入公共素材库，影视工业技艺化作可复用智能积木：ReinLab 将动作、表演与运镜逐项拆解，',
        voice: 'narrator',
      },
      {
        atSec: 36.8,
        endSec: 45.0,
        en: 'into reusable directorial building blocks—ready to inspect, recombine, and carry into any future scene.',
        zh: '沉淀为可检视、可重组、可跨项目直接带入新镜头的导演级资产。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: { type: 'navigate-showcase', key: 'crtvMuseum', sfx: 'shutter' },
      },
      {
        atSec: 0.8,
        action: { type: 'click-tab', label: '世界', beaconLabel: '01 WORLD SCALE', skipIfSelected: true },
      },
      {
        atSec: 5.8,
        action: { type: 'click-tab', label: '正文', beaconLabel: '02 SCRIPT' },
      },
      {
        atSec: 9.6,
        action: { type: 'click-tab', label: '分镜', beaconLabel: '03 LIVE 3D STAGE' },
      },
      {
        atSec: 12.6,
        action: {
          type: 'orbit-3d',
          selector: '.lv-canvas',
          dx: 265,
          dy: -42,
          durationMs: 2600,
          beaconLabel: 'LIVE 3D ORBIT',
        },
      },
      {
        atSec: 15.8,
        action: {
          type: 'orbit-3d',
          selector: '.lv-canvas',
          dx: -165,
          dy: 26,
          durationMs: 1850,
        },
      },
      {
        atSec: 18.2,
        action: { type: 'select-shot', shotNumber: 6, beaconLabel: 'SHOT 06 · 林汐' },
      },
      {
        atSec: 22.0,
        action: { type: 'select-shot', shotNumber: 8, beaconLabel: 'SHOT 08 · 发现之旅' },
      },
      {
        atSec: 23.3,
        action: {
          type: 'operate-character',
          durationMs: 3600,
          deltaDeg: 52,
          beaconLabel: 'LIVE ACTOR POSE',
        },
      },
      {
        atSec: 28.0,
        action: { type: 'click-tab', label: '素材', beaconLabel: '04 CREATIVE VAULT' },
      },
      {
        atSec: 30.8,
        action: {
          type: 'inspect-vault',
          category: 'motion',
          titleMatch: '林汐·展厅漫步仰望',
          beaconLabel: 'VAULT · 动作 MOTION',
        },
      },
      {
        atSec: 36.2,
        action: {
          type: 'inspect-vault',
          category: 'performance',
          titleMatch: '西装男子凝视转场复切',
          beaconLabel: 'VAULT · 表演 ACTING',
        },
      },
      {
        atSec: 41.4,
        action: {
          type: 'inspect-vault',
          category: 'camera',
          titleMatch: '镜头 1 · 水上科幻拱门通道',
          beaconLabel: 'VAULT · 运镜 CAMERA',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 06 · EXPL — EXPLORATION STUDIO (156.429s – 188.571s | 15.0 bars)
  // 星海广场 · 12月16日 — 54 Real Photos + Stops + Live ▶ 预演 Flythrough
  // =========================================================================
  {
    id: 'act-06-expl',
    num: 6,
    code: 'EXPL',
    label: '04 规划探索',
    en: 'SECTION 04 // EXPLORATION STUDIO',
    startSec: 156.429,
    durationSec: 32.142,
    voUrl: '/tour/vo-06.mp3',
    voDelaySec: 0.8,
    voDurationSec: 24.504,
    voClips: [
      { id: 'vo-06', url: '/tour/vo-06.mp3', atSec: 0.8, durationSec: 24.504, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 13.4,
        en: 'Laboratory four: Exploration Studio—where intelligence meets the physical world. Here stands a real winter coastal shoot in Dalian: Xinghai Square on December sixteenth, backed by fifty-four reference photographs, solar azimuth curves, and wind windows.',
        zh: '第四实验室：规划探索台——让智能走入真实地理世界。眼前是一份真实大连冬日海景拍摄计划「星海广场 · 12月16日」，汇集 54 张参考实拍、真实太阳方位曲线与风场窗口。',
        voice: 'narrator',
      },
      {
        atSec: 13.4,
        endSec: 25.4,
        en: 'Engage Live Rehearsal—watch the camera sweep across the shoreline, previewing every vantage point and beam of light before you pack a lens.',
        zh: '点击启动实时地图预演——镜头沿海岸线顺次掠过每一处机位，在出发前便把光影与视角尽收眼底。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: { type: 'navigate-showcase', key: 'explDalian', sfx: 'shutter' },
      },
      {
        atSec: 5.6,
        action: {
          type: 'click-tour',
          target: 'expl-stop-0',
          fallbackSelector: '.ex-list button',
          beaconLabel: '星海广场 · SPOT 01',
          sfx: 'click',
        },
      },
      {
        atSec: 10.0,
        action: {
          type: 'click-tour',
          target: 'expl-stop-1',
          fallbackSelector: '.ex-list button',
          beaconLabel: 'COASTAL SPOT 02',
          sfx: 'click',
        },
      },
      {
        atSec: 15.0,
        action: {
          type: 'click-tour',
          target: 'expl-rehearse',
          fallbackSelector: '.exl-rehearse-trigger',
          beaconLabel: '▶ LIVE REHEARSAL',
          sfx: 'extract',
        },
      },
      // Stylish mid-preview stop after ~15.5s of live coastal camera flythrough (including 5s pure music swell)
      {
        atSec: 30.6,
        action: {
          type: 'click-tour',
          target: 'expl-rehearse',
          fallbackSelector: '.exl-rehearse-trigger',
          beaconLabel: 'STOP PREVIEW',
          sfx: 'click',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 07 · ENGR — ENGINEERING PLATFORM (188.571s – 222.857s | 16.0 bars)
  // 智慧文旅多仓平台 — LiveEngineering 01 地图 -> 02 拍板 -> 03 落地 -> 04 验收 -> 05 仓库
  // =========================================================================
  {
    id: 'act-07-engr',
    num: 7,
    code: 'ENGR',
    label: '05 工程开发',
    en: 'SECTION 05 // ENGINEERING PLATFORM',
    startSec: 188.571,
    durationSec: 34.286,
    voUrl: '/tour/vo-07.mp3',
    voDelaySec: 0.8,
    voDurationSec: 30.432,
    voClips: [
      { id: 'vo-07', url: '/tour/vo-07.mp3', atSec: 0.8, durationSec: 30.432, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 11.2,
        en: 'Laboratory five: Engineering Platform—built for real multi-repository production. Inside the Smart Cultural Tourism platform, open the Architecture Map to inspect every connected service at once.',
        zh: '第五实验室：工程开发平台——为真实多仓软件生产而生。打开「智慧文旅多仓平台」，先在 01 地图中总览跨仓库服务全景架构。',
        voice: 'narrator',
      },
      {
        atSec: 11.2,
        endSec: 23.6,
        en: 'Lock decisions in Plan, drive autonomous implementation in Build, run real browser checks in Verify, and audit every branch and commit in Repo.',
        zh: '在 02 拍板冻结技术方案，在 03 落地推进工程实现，在 04 验收实机巡检浏览器页面，并在 05 仓库审计每一条分支与提交。',
        voice: 'narrator',
      },
      {
        atSec: 23.6,
        endSec: 31.3,
        en: 'Five laboratories—research, learning, creation, fieldwork, and engineering—running as one unified operating system.',
        zh: '研究、学习、创作、探索、工程——五座实验室，此刻已作为同一套操作系统协同运转。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: { type: 'navigate-showcase', key: 'engrTourism', face: '01', sfx: 'shutter' },
      },
      { atSec: 11.2, action: { type: 'click-tab', label: '拍板', beaconLabel: '02 PLAN & SPECS' } },
      { atSec: 15.4, action: { type: 'click-tab', label: '落地', beaconLabel: '03 LIVE BUILD' } },
      { atSec: 19.6, action: { type: 'click-tab', label: '验收', beaconLabel: '04 LIVE VERIFY' } },
      { atSec: 24.2, action: { type: 'click-tab', label: '仓库', beaconLabel: '05 MULTI-REPO' } },
    ],
  },

  // =========================================================================
  // ACT 08 · OPEN JAW — 戛然而止半开口收尾 (222.857s – 238.929s | 7.5 bars)
  // Probes 06 AUTO & 07 DATA -> RGB Glitch -> Obsidian #080808 Wireframe ∞ + 440Hz Muffle
  // -> Unresolved Bar 111.0 Downbeat Cut (sfx: 'open-jaw-cut' @ 15.000s)!
  // =========================================================================
  {
    id: 'act-08-open-jaw',
    num: 8,
    code: 'OPEN JAW',
    label: '06·07 信号待续',
    en: 'SIGNAL SUSPENDED // 06 AUTO · 07 DATA',
    startSec: 222.857,
    durationSec: 16.072,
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
      { atSec: 0.0, action: { type: 'lockdown', stage: 'probing', progress: 22 } },
      { atSec: 2.0, action: { type: 'lockdown', stage: 'probing', progress: 58 } },
      { atSec: 4.2, action: { type: 'lockdown', stage: 'probing', progress: 88 } },
      { atSec: 6.2, action: { type: 'sfx', kind: 'glitch' } },
      { atSec: 6.2, action: { type: 'lockdown', stage: 'glitch' } },
      { atSec: 6.7, action: { type: 'audio-muffle', muffled: true, durationSec: 0.35 } },
      { atSec: 6.7, action: { type: 'lockdown', stage: 'open-jaw' } },
      // Abrupt unresolved cliffhanger shear right on Bar 111.0 downbeat (237.857s)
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

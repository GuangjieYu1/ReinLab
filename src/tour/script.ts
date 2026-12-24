/**
 * ReinLab Cinematic Walkthrough — Master Script & 112 BPM Beat-Locked Timeline
 *
 * All VO durations are measured from the generated neural audio in `public/tour/`
 * (see `public/tour/manifest.json`). Total runtime: 184.286s (86.0 bars @ 112 BPM).
 */

import type { LockdownStage } from './tourStore';

export const TOUR_BPM = 112;
export const TOUR_BEAT_SEC = 60 / TOUR_BPM;
export const TOUR_BAR_SEC = TOUR_BEAT_SEC * 4;
export const TOUR_BGM_URL = '/tour/bgm.mp3';

export type TourVoiceRole = 'narrator' | 'security';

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
  | { type: 'lockdown'; stage: LockdownStage; progress?: number }
  | { type: 'navigate'; search: string; sfx?: 'click' | 'shutter' | 'extract' }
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
  | { type: 'sfx'; kind: 'click' | 'key' | 'shutter' | 'extract' | 'glitch' | 'resolve' }
  | { type: 'vo'; url: string; role: TourVoiceRole };

export interface TourCue {
  /** Offset in seconds relative to this act's startSec. */
  atSec: number;
  action: TourCueAction;
}

export interface TourAct {
  id: string;
  /** 1-indexed act number (1..10). */
  num: number;
  /** Short Rhine code shown in top-right stepper (e.g. ACCESS, CURR, RSCH, LOCKDOWN). */
  code: string;
  /** Chinese display label. */
  label: string;
  /** English subtitle / section title. */
  en: string;
  /** Absolute timeline start time in seconds. */
  startSec: number;
  /** Exact act duration in seconds (aligned to 112 BPM half-bar grid). */
  durationSec: number;
  /** Primary VO MP3 URL for this act. */
  voUrl: string;
  /** Delay in seconds from act startSec before primary VO begins. */
  voDelaySec: number;
  /** Exact measured duration of primary VO in seconds. */
  voDurationSec: number;
  /** Full list of VO clips in this act (Act 10 has security vo-10a + finale vo-10b). */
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
    en: 'OS BOOT & CREDENTIAL ACCESS',
    startSec: 0.0,
    durationSec: 16.071,
    voUrl: '/tour/vo-01.mp3',
    voDelaySec: 1.5,
    voDurationSec: 13.608,
    voClips: [
      { id: 'vo-01', url: '/tour/vo-01.mp3', atSec: 1.5, durationSec: 13.608, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 1.5,
        endSec: 7.4,
        en: 'Welcome to ReinLab LLC. ReinLab is a personal AI research and creation operating system—',
        zh: '欢迎来到 ReinLab LLC。ReinLab 是一套面向个人的 AI 研究与创作操作系统——',
        voice: 'narrator',
      },
      {
        atSec: 7.4,
        endSec: 15.2,
        en: 'where seven specialized workbenches share one archive, one memory, and one disciplined design language.',
        zh: '七座专业工作台共享同一档案库、同一套记忆，以及克制精密的工业设计语言。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'lockdown', stage: 'boot' } },
      { atSec: 0.15, action: { type: 'navigate', search: '?preview=login' } },
      { atSec: 2.1, action: { type: 'lockdown', stage: 'none' } },
      {
        atSec: 3.6,
        action: { type: 'login-type', field: 'identity', value: 'DEMO · VISITOR-01', durationMs: 1450 },
      },
      {
        atSec: 6.1,
        action: { type: 'login-type', field: 'key', value: 'RHINE-DEMO-01', durationMs: 950 },
      },
      { atSec: 8.6, action: { type: 'login-submit' } },
      {
        atSec: 11.4,
        action: { type: 'navigate', search: '?preview=entry&design=mobius', sfx: 'extract' },
      },
    ],
  },

  // =========================================================================
  // ACT 02 · ARCHIVE (16.071s – 33.214s | 8.0 bars)
  // =========================================================================
  {
    id: 'act-02-archive',
    num: 2,
    code: 'ARCHIVE',
    label: '莫比乌斯档案',
    en: 'MÖBIUS CHOOSER & 3D ARCHIVE FIELD',
    startSec: 16.071,
    durationSec: 17.143,
    voUrl: '/tour/vo-02.mp3',
    voDelaySec: 0.8,
    voDurationSec: 13.92,
    voClips: [
      { id: 'vo-02', url: '/tour/vo-02.mp3', atSec: 0.8, durationSec: 13.92, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.8,
        endSec: 6.9,
        en: 'Every workflow begins at the Möbius selector. Orbit across seven departments,',
        zh: '每一项工作都始于莫比乌斯选择器。在七大部门之间环轨巡航，',
        voice: 'narrator',
      },
      {
        atSec: 6.9,
        endSec: 15.0,
        en: 'step into the three-dimensional archive field, extract dossier X—013, and descend directly into live execution.',
        zh: '步入三维档案场，抽取编号 X—013 案卷，径直切入实时执行界面。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'navigate', search: '?preview=entry&design=mobius' } },
      { atSec: 1.6, action: { type: 'key', key: 'ArrowRight', repeat: 2, intervalMs: 950 } },
      { atSec: 4.1, action: { type: 'key', key: 'ArrowLeft', repeat: 2, intervalMs: 650 } },
      {
        atSec: 6.0,
        action: {
          type: 'navigate',
          search: '?preview=files&studio=curriculum&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      { atSec: 8.6, action: { type: 'key', key: 'ArrowDown', repeat: 1, intervalMs: 600 } },
      { atSec: 9.8, action: { type: 'key', key: 'ArrowUp', repeat: 1, intervalMs: 600 } },
      {
        atSec: 11.1,
        action: { type: 'click', selector: '.fx-access', beaconLabel: 'EXTRACT X—013', sfx: 'extract' },
      },
      {
        atSec: 14.3,
        action: { type: 'click', selector: '.fp-go', beaconLabel: 'ENTER CURR', sfx: 'shutter' },
      },
    ],
  },

  // =========================================================================
  // ACT 03 · CURR (33.214s – 51.428s | 8.5 bars)
  // =========================================================================
  {
    id: 'act-03-curr',
    num: 3,
    code: 'CURR',
    label: '01 学科课程',
    en: 'SECTION 01 · CURRICULUM STUDIO',
    startSec: 33.214,
    durationSec: 18.214,
    voUrl: '/tour/vo-03.mp3',
    voDelaySec: 0.9,
    voDurationSec: 15.216,
    voClips: [
      { id: 'vo-03', url: '/tour/vo-03.mp3', atSec: 0.9, durationSec: 15.216, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.9,
        endSec: 8.2,
        en: 'Section one: Curriculum Studio. Self-directed mastery built on gated preparation pipelines and independent review.',
        zh: '第一部门：学科课程工作室。基于门禁备课流水线与独立审查机制的自学闭环。',
        voice: 'narrator',
      },
      {
        atSec: 8.2,
        endSec: 16.4,
        en: 'Patch only what fails, verify every source, then enter the classroom with unit-scoped memory.',
        zh: '每轮只修失败项、核验每一份教材来源，再进入按单元隔离记忆的互动课堂。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'navigate',
          search: '?preview=workbench&studio=curriculum&file=0&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      {
        atSec: 1.6,
        action: {
          type: 'replay',
          bench: 'curriculum',
          beaconLabel: '10× SCOUT REPLAY',
          beaconSelector: '.en-tabs [aria-selected="true"]',
          sfx: 'extract',
        },
      },
      {
        atSec: 7.6,
        action: {
          type: 'click-tour',
          target: 'curr-step03',
          fallbackLabel: '技能地图',
          beaconLabel: '03 SKILL MAP',
          sfx: 'shutter',
        },
      },
      {
        atSec: 11.8,
        action: {
          type: 'click-tour',
          target: 'curr-step04',
          fallbackLabel: '深度学习',
          beaconLabel: '04 DEEP LEARN',
          sfx: 'shutter',
        },
      },
      {
        atSec: 15.4,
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
  // ACT 04 · RSCH (51.428s – 70.714s | 9.0 bars)
  // =========================================================================
  {
    id: 'act-04-rsch',
    num: 4,
    code: 'RSCH',
    label: '02 实验研究',
    en: 'SECTION 02 · RESEARCH WORKBENCH',
    startSec: 51.428,
    durationSec: 19.286,
    voUrl: '/tour/vo-04.mp3',
    voDelaySec: 0.9,
    voDurationSec: 16.392,
    voClips: [
      { id: 'vo-04', url: '/tour/vo-04.mp3', atSec: 0.9, durationSec: 16.392, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.9,
        endSec: 8.8,
        en: 'Section two: Research Workbench. Dissect foundational papers layer by layer, manipulate live attention geometry,',
        zh: '第二部门：实验研究工作台。逐层拆解经典论文，交互演示注意力几何与机理，',
        voice: 'narrator',
      },
      {
        atSec: 8.8,
        endSec: 17.5,
        en: 'verify reproducible baselines, and dispatch multi-agent swarms or autonomous experiment loops—every claim anchored to evidence.',
        zh: '核验最小复现基线，并派发多智能体群研或自研循环——每条论断皆有证据可溯。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'navigate',
          search: '?preview=workbench&studio=research&file=0&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      {
        atSec: 1.4,
        action: {
          type: 'click-tour',
          target: 'rsch-swarm',
          fallbackLabel: '群研',
          beaconLabel: '02 SWARM',
          sfx: 'shutter',
        },
      },
      {
        atSec: 2.4,
        action: {
          type: 'replay',
          bench: 'research',
          beaconLabel: '10× SWARM REPLAY',
          beaconSelector: '.en-tabs [aria-selected="true"]',
          sfx: 'extract',
        },
      },
      {
        atSec: 6.2,
        action: { type: 'click-tab', label: '通信', beaconLabel: 'SWARM BUS' },
      },
      {
        atSec: 9.8,
        action: {
          type: 'click-tour',
          target: 'rsch-master',
          fallbackLabel: '定稿',
          beaconLabel: '01 MASTER',
          sfx: 'shutter',
        },
      },
      {
        atSec: 15.2,
        action: {
          type: 'click-tour',
          target: 'rsch-vault',
          fallbackLabel: '证据库',
          beaconLabel: '03 VAULT',
          sfx: 'shutter',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 05 · ENGR (70.714s – 90.000s | 9.0 bars)
  // =========================================================================
  {
    id: 'act-05-engr',
    num: 5,
    code: 'ENGR',
    label: '03 工程开发',
    en: 'SECTION 03 · ENGINEERING STUDIO',
    startSec: 70.714,
    durationSec: 19.286,
    voUrl: '/tour/vo-05.mp3',
    voDelaySec: 0.9,
    voDurationSec: 16.992,
    voClips: [
      { id: 'vo-05', url: '/tour/vo-05.mp3', atSec: 0.9, durationSec: 16.992, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.9,
        endSec: 9.6,
        en: 'Section three: Engineering Studio. One dossier, one Git repository, four synchronized faces: Requirements, Development, Testing, and Ontology.',
        zh: '第三部门：工程开发台。一份档案对应一座 Git 仓库，需求、开发、测试、本体四面联动。',
        voice: 'narrator',
      },
      {
        atSec: 9.6,
        endSec: 18.1,
        en: 'Every issue, commit, test case, and architectural concept stays traceable.',
        zh: '从需求到提交、从测试用例到系统本体，完整追溯链贯穿始终。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'navigate',
          search: '?preview=workbench&studio=engineering&file=0&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      { atSec: 5.5, action: { type: 'click-tab', label: '开发', beaconLabel: '02 DEVELOPMENT' } },
      { atSec: 10.4, action: { type: 'click-tab', label: '测试', beaconLabel: '03 TESTING' } },
      { atSec: 14.5, action: { type: 'click-tab', label: '本体', beaconLabel: '04 ONTOLOGY' } },
    ],
  },

  // =========================================================================
  // ACT 06 · CRTV (90.000s – 107.143s | 8.0 bars)
  // =========================================================================
  {
    id: 'act-06-crtv',
    num: 6,
    code: 'CRTV',
    label: '04 视觉创作',
    en: 'SECTION 04 · CREATIVE STUDIO',
    startSec: 90.0,
    durationSec: 17.143,
    voUrl: '/tour/vo-06.mp3',
    voDelaySec: 0.9,
    voDurationSec: 14.784,
    voClips: [
      { id: 'vo-06', url: '/tour/vo-06.mp3', atSec: 0.9, durationSec: 14.784, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.9,
        endSec: 8.4,
        en: 'Section four: Creative Studio. Build a living canon first—entity graphs, timelines, and continuity audits—',
        zh: '第四部门：创作工作台。先立活体世界观——关系图、年表与设定矛盾审计，',
        voice: 'narrator',
      },
      {
        atSec: 8.4,
        endSec: 16.0,
        en: 'then draft manuscripts against world rules and hand scene beats straight into visual storyboards.',
        zh: '再对照设定撰写正文，并将章节节拍无缝交接至分镜与视觉工作面。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'navigate',
          search: '?preview=workbench&studio=creative&file=0&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      {
        atSec: 0.6,
        action: { type: 'click-tab', label: '世界', beaconLabel: '01 WORLD', skipIfSelected: true },
      },
      {
        atSec: 1.6,
        action: {
          type: 'replay',
          bench: 'creative',
          beaconLabel: '10× STUDIO REPLAY',
          beaconSelector: '.en-tabs [aria-selected="true"]',
          sfx: 'extract',
        },
      },
      {
        atSec: 4.2,
        action: {
          type: 'click-tour',
          target: 'crtv-world-map',
          beaconLabel: 'WORLD MAP',
          sfx: 'click',
        },
      },
      { atSec: 7.4, action: { type: 'click-tab', label: '正文', beaconLabel: '02 STORY' } },
      { atSec: 11.2, action: { type: 'click-tab', label: '分镜', beaconLabel: '03 STORYBOARD' } },
      { atSec: 14.8, action: { type: 'click-tab', label: '素材', beaconLabel: '04 VAULT' } },
    ],
  },

  // =========================================================================
  // ACT 07 · AUTO (107.143s – 124.286s | 8.0 bars)
  // =========================================================================
  {
    id: 'act-07-auto',
    num: 7,
    code: 'AUTO',
    label: '05 自动化',
    en: 'SECTION 05 · AUTOMATION STUDIO',
    startSec: 107.143,
    durationSec: 17.143,
    voUrl: '/tour/vo-07.mp3',
    voDelaySec: 0.9,
    voDurationSec: 14.832,
    voClips: [
      { id: 'vo-07', url: '/tour/vo-07.mp3', atSec: 0.9, durationSec: 14.832, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.9,
        endSec: 8.2,
        en: 'Section five: Automation Studio. Turn plain-language routines and visual node graphs into reliable background operations,',
        zh: '第五部门：自动化工作台。将自然语言例程与可视化节点图转化为稳健的后台流水线，',
        voice: 'narrator',
      },
      {
        atSec: 8.2,
        endSec: 16.0,
        en: 'complete with live telemetry, self-healing diagnostics, and human approval before any write.',
        zh: '内置实时常驻看板、故障自愈诊断，以及每次外部写入前的人工确认门禁。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'navigate',
          search: '?preview=workbench&studio=automation&file=0&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      { atSec: 4.9, action: { type: 'click-tab', label: '节点', beaconLabel: '02 GRAPH' } },
      { atSec: 9.2, action: { type: 'click-tab', label: '运行', beaconLabel: '04 RUNS' } },
      { atSec: 13.0, action: { type: 'click-tab', label: '维护', beaconLabel: '05 MAINTAIN' } },
    ],
  },

  // =========================================================================
  // ACT 08 · EXPL (124.286s – 141.429s | 8.0 bars)
  // =========================================================================
  {
    id: 'act-08-expl',
    num: 8,
    code: 'EXPL',
    label: '06 规划探索',
    en: 'SECTION 06 · EXPLORATION STUDIO',
    startSec: 124.286,
    durationSec: 17.143,
    voUrl: '/tour/vo-08.mp3',
    voDelaySec: 0.9,
    voDurationSec: 14.016,
    voClips: [
      { id: 'vo-08', url: '/tour/vo-08.mp3', atSec: 0.9, durationSec: 14.016, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.9,
        endSec: 7.9,
        en: 'Section six: Exploration Studio. Compute true solar azimuth across vector maps, preview shadows in studio models,',
        zh: '第六部门：规划探索台。在矢量地图上实时计算真实太阳方位，以 2.5D 白模预演光影，',
        voice: 'narrator',
      },
      {
        atSec: 7.9,
        endSec: 15.2,
        en: 'replan schedules on location when weather shifts, and map every frame back for review.',
        zh: '天气突变时现场即时重排，拍毕将每张成片落回地图完成复盘。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'navigate',
          search: '?preview=workbench&studio=exploration&file=0&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      {
        atSec: 1.6,
        action: {
          type: 'replay',
          bench: 'exploration',
          beaconLabel: '10× ROUTE REPLAY',
          beaconSelector: '.en-tabs [aria-selected="true"]',
          sfx: 'extract',
        },
      },
      {
        atSec: 7.6,
        action: {
          type: 'click-tour',
          target: 'expl-stop-0',
          fallbackSelector: '.ex-list button',
          beaconLabel: '港东五街 · SPOT',
          sfx: 'click',
        },
      },
      { atSec: 10.2, action: { type: 'click-tab', label: '机位', beaconLabel: '02 SPOT DETAILS' } },
      { atSec: 14.2, action: { type: 'click-tab', label: '现场', beaconLabel: '03 FIELD' } },
    ],
  },

  // =========================================================================
  // ACT 09 · DATA (141.429s – 157.500s | 7.5 bars)
  // =========================================================================
  {
    id: 'act-09-data',
    num: 9,
    code: 'DATA',
    label: '07 数据分析',
    en: 'SECTION 07 · DATA LAB & MODEL GATEWAY',
    startSec: 141.429,
    durationSec: 16.071,
    voUrl: '/tour/vo-09.mp3',
    voDelaySec: 0.9,
    voDurationSec: 13.44,
    voClips: [
      { id: 'vo-09', url: '/tour/vo-09.mp3', atSec: 0.9, durationSec: 13.44, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 0.9,
        endSec: 7.8,
        en: 'Section seven: Data Engineering Lab. Ask questions to branch visual data threads, inspect derived tables and charts,',
        zh: '第七部门：数据工程实验台。以自然语言提问分叉数据线程，即时派生图表与代码，',
        voice: 'narrator',
      },
      {
        atSec: 7.8,
        endSec: 14.6,
        en: 'and govern every model, budget, and connector through one unified gateway.',
        zh: '并通过统一设置与模型网关集中治理所有模型、预算与连接器。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'navigate',
          search: '?preview=workbench&studio=data&file=0&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      {
        atSec: 4.4,
        action: { type: 'click', selector: '.dft-hints button', beaconLabel: 'DATA AGENT', sfx: 'click' },
      },
      { atSec: 9.8, action: { type: 'open-settings', beaconLabel: 'UNIFIED GATEWAY' } },
      { atSec: 14.6, action: { type: 'close-settings' } },
    ],
  },

  // =========================================================================
  // ACT 10 · LOCKDOWN & FINALE (157.500s – 184.286s | 12.5 bars)
  // =========================================================================
  {
    id: 'act-10-lockdown',
    num: 10,
    code: 'X—000',
    label: '机密封锁 · 终章',
    en: 'CLASSIFIED ARCHIVE & FINALE',
    startSec: 157.5,
    durationSec: 26.786,
    voUrl: '/tour/vo-10a.mp3',
    voDelaySec: 1.4,
    voDurationSec: 12.984,
    voClips: [
      { id: 'vo-10a', url: '/tour/vo-10a.mp3', atSec: 1.4, durationSec: 12.984, role: 'security' },
      { id: 'vo-10b', url: '/tour/vo-10b.mp3', atSec: 16.4, durationSec: 8.16, role: 'narrator' },
    ],
    subtitles: [
      {
        atSec: 1.4,
        endSec: 5.2,
        en: 'Cross-checking authorization key...',
        zh: '正在核验授权密钥……',
        voice: 'security',
      },
      {
        atSec: 5.2,
        endSec: 10.6,
        en: 'WARNING: Archive X—000 is classified. Illicit access detected.',
        zh: '警告：编号 X—000 档案属于最高机密。检测到非法访问。',
        voice: 'security',
      },
      {
        atSec: 10.6,
        endSec: 14.6,
        en: 'Permission denied. Returning to public channel.',
        zh: '权限已拒绝。正在返回公共通道。',
        voice: 'security',
      },
      {
        atSec: 16.4,
        endSec: 20.6,
        en: 'Precision without clutter. Add knowledge. Subtract limits.',
        zh: '精密而不繁杂。增益所知，消减边界。',
        voice: 'narrator',
      },
      {
        atSec: 20.6,
        endSec: 25.0,
        en: 'Welcome to ReinLab.',
        zh: '欢迎来到 ReinLab。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'close-settings' } },
      { atSec: 0.1, action: { type: 'lockdown', stage: 'probing', progress: 18 } },
      { atSec: 1.4, action: { type: 'lockdown', stage: 'probing', progress: 52 } },
      { atSec: 2.9, action: { type: 'lockdown', stage: 'probing', progress: 87 } },
      { atSec: 3.85, action: { type: 'sfx', kind: 'glitch' } },
      { atSec: 3.85, action: { type: 'lockdown', stage: 'glitch' } },
      { atSec: 4.35, action: { type: 'audio-muffle', muffled: true, durationSec: 0.35 } },
      { atSec: 4.35, action: { type: 'lockdown', stage: 'lockdown' } },
      { atSec: 14.55, action: { type: 'audio-muffle', muffled: false, durationSec: 0.45 } },
      { atSec: 14.55, action: { type: 'sfx', kind: 'resolve' } },
      { atSec: 14.55, action: { type: 'lockdown', stage: 'dissolve' } },
      {
        atSec: 15.1,
        action: { type: 'navigate', search: '?preview=entry&design=mobius' },
      },
      { atSec: 16.0, action: { type: 'lockdown', stage: 'finale' } },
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

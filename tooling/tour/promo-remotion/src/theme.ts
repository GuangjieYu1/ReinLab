export type PromoLang = 'zh' | 'en' | 'ja';

export const VIDEO_WIDTH = 1920;
export const VIDEO_HEIGHT = 1080;
export const VIDEO_FPS = 60;
export const TOUR_BPM = 112;
export const BEAT_SEC = 60 / TOUR_BPM;
export const BAR_SEC = BEAT_SEC * 4;

export const HERO90_DURATION_SEC = 90.0;
export const HERO90_FRAMES = Math.round(HERO90_DURATION_SEC * VIDEO_FPS); // 5400

export const SIZZLE40_DURATION_SEC = 40.0;
export const SIZZLE40_FRAMES = Math.round(SIZZLE40_DURATION_SEC * VIDEO_FPS); // 2400

export const secToFrame = (sec: number): number => Math.round(sec * VIDEO_FPS);
export const beatToFrame = (beat: number): number => Math.round(beat * BEAT_SEC * VIDEO_FPS);

/** Exact Rhine Lab LLC · Analysis OS visual design tokens */
export const RHINE = {
  paper: '#F4F3EF',
  paperWarm: '#F0EEEA',
  paperDeep: '#E6E4DF',
  white: '#FBFBF9',
  obsidian: '#080808',
  obsidianCard: 'rgba(14, 13, 14, 0.92)',
  ink: '#141213',
  ink2: '#3A3837',
  ink3: '#6B6865',
  ink4: '#9A9792',
  line: '#C9C6C0',
  lineDark: 'rgba(255, 255, 255, 0.14)',
  accent: '#FF6A00',
  accentWarm: '#FF7A1A',
  accentWash: 'rgba(255, 106, 0, 0.14)',
  signal: '#C2F63A',
  danger: '#D6402B',
} as const;

export const FONTS = {
  display:
    "'Archivo', 'PingFang SC', 'Hiragino Sans GB', 'Hiragino Kaku Gothic ProN', 'Noto Sans SC', -apple-system, sans-serif",
  ui: "'DM Sans', 'PingFang SC', 'Hiragino Sans GB', 'Hiragino Kaku Gothic ProN', 'Noto Sans SC', -apple-system, sans-serif",
  mono: "'IBM Plex Mono', 'SF Mono', Menlo, ui-monospace, monospace",
  serif: "'Noto Serif SC', 'Songti SC', Georgia, serif",
} as const;

export const LAB_META = [
  { num: '01', code: 'RSCH', zh: '研究', en: 'RESEARCH', ja: '研究' },
  { num: '02', code: 'CURR', zh: '课程', en: 'CURRICULUM', ja: '課程' },
  { num: '03', code: 'CRTV', zh: '创作', en: 'CREATIVE', ja: '創作' },
  { num: '04', code: 'EXPL', zh: '探索', en: 'EXPLORATION', ja: '探索' },
  { num: '05', code: 'ENGR', zh: '工程', en: 'ENGINEERING', ja: '工学' },
] as const;

export type CameraMotionKind =
  | 'push-in'
  | 'pull-back'
  | 'orbit-tilt'
  | 'match-cut'
  | 'split-compare'
  | 'hard-cut'
  | 'static';

export type SceneLayoutMode =
  | 'standard'
  | 'hero-intro'
  | 'archive-rail'
  | 'rsch-split-expand' // Hero90 #3: left 1/3 budget+team -> expands to full Comm Bus
  | 'sequential-cut' // Primary clip then hard/match cut to secondary at splitSec
  | 'crtv-1to1-seam' // Hero90 #7: 3D Pre-Vis -> vertical orange seam -> Final Film 1:1 (ZERO zoom/pan!)
  | 'coastal-breathe' // Hero90 #10: full canvas, zero camera transform, ALL chrome/title gone by cleanAfterSec
  | 'engr-split-expand' // Hero90 #12: left 2/3 lanes + right 1/3 browser -> expands to full PASS
  | 'open-jaw-hero' // Hero90 #13: convergence -> glitch -> mobius -> solid #080808 at openJawCutSec
  | 'open-jaw-sizzle'; // Sizzle40 #11: mobius -> solid #080808 at openJawCutSec

export interface LocalizedText {
  zh: string;
  en: string;
  ja: string;
}

export interface NormalizedPromoScene {
  id: string;
  index: number;
  startSec: number;
  endSec: number;
  theme: 'obsidian' | 'paper';
  eyebrow: string;
  labNum?: string;
  labCode?: string;
  title: LocalizedText;
  purposeLine: LocalizedText;
  kineticHit?: LocalizedText;
  secondaryLabel?: LocalizedText;
  cameraMotion: CameraMotionKind;
  layoutMode: SceneLayoutMode;
  clipByLang: Record<PromoLang, string>;
  secondaryClipByLang?: Record<PromoLang, string>;
  tertiaryClipByLang?: Record<PromoLang, string>; // Hero90 #13 second open-jaw segment
  splitSec?: number; // absolute timeline sec for sequential switch or split transition
  seamStartSec?: number; // Hero90 #7 seam reveal start
  seamEndSec?: number; // Hero90 #7 seam reveal finish
  cleanAfterSec?: number; // Hero90 #10 remove all UI furniture by 60.0s
  titleHoldUntilSec?: number; // R1 hold duration
  slamOnEntry?: boolean; // R4 full-frame impact budget (Hero90: 2 slams; Sizzle40: 3 slams)
  wipeOnEntry?: boolean;
}

export interface NormalizedSubtitleCue {
  startSec: number;
  endSec: number;
  text: LocalizedText;
  voice: 'narrator' | 'security';
}

export interface NormalizedTierPlan {
  tier: 'hero90' | 'sizzle40';
  durationSec: number;
  openJawCutSec: number;
  audioByLang: Record<PromoLang, string>;
  scenes: NormalizedPromoScene[];
  subtitles: NormalizedSubtitleCue[];
}

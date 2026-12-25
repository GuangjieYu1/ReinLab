import type { CSSProperties, HTMLAttributes, ReactNode, Ref } from 'react';
import type { AutomationCockpit } from '../../../../../../packages/contracts/src/automation-cockpit';
import './tokens.css';

export type CockpitThemeArchetype = AutomationCockpit.ThemeArchetype;
export type CockpitDensity = AutomationCockpit.ThemeDensity;
export type CockpitMotionFeel = AutomationCockpit.ThemeMotion;
export type CockpitFrameVariant = 'panel' | 'card' | 'dock' | 'cavity' | 'alert';
export type CockpitAttention = AutomationCockpit.AttentionTier;
export type ResolvedPaletteInput =
  | Partial<AutomationCockpit.ResolvedPalette>
  | Record<string, unknown>;

/**
 * Palette consumed by both CSS custom properties and the Canvas 2D Hydro Kernel.
 * Accepts partial overrides from `blueprint.theme.resolvedPalette`.
 */
export interface CockpitThemePalette {
  bgCanvas: string;
  bgSurface: string;
  bgPanel: string;
  bgPanelStrong: string;
  inkPrimary: string;
  inkSecondary: string;
  inkMuted: string;
  borderSubtle: string;
  borderStrong: string;
  accent: string;
  accent2: string;
  accentInk: string;
  signal: string;
  sevOk: string;
  sevInfo: string;
  sevWarn: string;
  sevCritical: string;
  trackMain: string;
  trackMainCore: string;
  trackFork: string;
  trackMerge: string;
  trackSkip: string;
  trackJump: string;
  trackSideTap: string;
  capsuleBg: string;
  capsuleBorder: string;
  capsuleInk: string;
  glowAlpha: number;
}

export const THEME_DEFAULT_PALETTES: Record<CockpitThemeArchetype, CockpitThemePalette> = {
  rhine: {
    bgCanvas: '#efede8',
    bgSurface: '#e6e3dc',
    bgPanel: 'rgba(252, 251, 248, 0.90)',
    bgPanelStrong: '#fbfaf7',
    inkPrimary: '#171514',
    inkSecondary: '#3d3936',
    inkMuted: '#6e6963',
    borderSubtle: 'rgba(23, 21, 20, 0.12)',
    borderStrong: 'rgba(23, 21, 20, 0.28)',
    accent: '#e06014',
    accent2: '#f08834',
    accentInk: '#fbfaf7',
    signal: '#2b7a57',
    sevOk: '#2b7a57',
    sevInfo: '#2563eb',
    sevWarn: '#d97706',
    sevCritical: '#c43625',
    trackMain: '#e06014',
    trackMainCore: '#fff6ed',
    trackFork: '#f08834',
    trackMerge: '#c74c0c',
    trackSkip: '#2b7a57',
    trackJump: '#c43625',
    trackSideTap: '#d97706',
    capsuleBg: '#171514',
    capsuleBorder: '#e06014',
    capsuleInk: '#fbfaf7',
    glowAlpha: 0.16,
  },
  atc: {
    bgCanvas: '#030a08',
    bgSurface: '#06130f',
    bgPanel: 'rgba(6, 18, 14, 0.84)',
    bgPanelStrong: 'rgba(8, 22, 17, 0.94)',
    inkPrimary: '#dcfce7',
    inkSecondary: '#9ad8b8',
    inkMuted: '#5a9478',
    borderSubtle: 'rgba(0, 255, 136, 0.18)',
    borderStrong: 'rgba(0, 255, 136, 0.38)',
    accent: '#00ff88',
    accent2: '#00d8ff',
    accentInk: '#030a08',
    signal: '#ffb300',
    sevOk: '#00ff88',
    sevInfo: '#00d8ff',
    sevWarn: '#ffb300',
    sevCritical: '#ff3b4e',
    trackMain: '#00ff88',
    trackMainCore: '#d8ffec',
    trackFork: '#00d8ff',
    trackMerge: '#00cc6e',
    trackSkip: '#00d8ff',
    trackJump: '#ff3b4e',
    trackSideTap: '#ffb300',
    capsuleBg: '#030a08',
    capsuleBorder: '#00ff88',
    capsuleInk: '#00ff88',
    glowAlpha: 0.48,
  },
  editorial: {
    bgCanvas: '#f6f2e8',
    bgSurface: '#ede7da',
    bgPanel: 'rgba(255, 253, 248, 0.94)',
    bgPanelStrong: '#fffdf8',
    inkPrimary: '#1b1817',
    inkSecondary: '#423c38',
    inkMuted: '#70665e',
    borderSubtle: 'rgba(27, 24, 23, 0.14)',
    borderStrong: 'rgba(27, 24, 23, 0.34)',
    accent: '#d9381e',
    accent2: '#d97706',
    accentInk: '#fffdf8',
    signal: '#0d7a6c',
    sevOk: '#0d7a6c',
    sevInfo: '#1d4ed8',
    sevWarn: '#b45309',
    sevCritical: '#c81e1e',
    trackMain: '#d9381e',
    trackMainCore: '#fff4ed',
    trackFork: '#0d7a6c',
    trackMerge: '#9f1e0e',
    trackSkip: '#0d7a6c',
    trackJump: '#c81e1e',
    trackSideTap: '#b45309',
    capsuleBg: '#1b1817',
    capsuleBorder: '#d9381e',
    capsuleInk: '#fffdf8',
    glowAlpha: 0.14,
  },
  wandering: {
    bgCanvas: '#04070d',
    bgSurface: '#080e1a',
    bgPanel: 'rgba(10, 18, 32, 0.80)',
    bgPanelStrong: 'rgba(12, 22, 38, 0.94)',
    inkPrimary: '#e8f4ff',
    inkSecondary: '#a8c7e2',
    inkMuted: '#6787a6',
    borderSubtle: 'rgba(0, 216, 255, 0.18)',
    borderStrong: 'rgba(0, 216, 255, 0.40)',
    accent: '#00d8ff',
    accent2: '#ffb300',
    accentInk: '#04070d',
    signal: '#ffb300',
    sevOk: '#00e5a0',
    sevInfo: '#00d8ff',
    sevWarn: '#ffb300',
    sevCritical: '#ff2a3c',
    trackMain: '#00d8ff',
    trackMainCore: '#d4fbff',
    trackFork: '#4da6ff',
    trackMerge: '#0099cc',
    trackSkip: '#00e5a0',
    trackJump: '#ff2a3c',
    trackSideTap: '#ffb300',
    capsuleBg: '#050b16',
    capsuleBorder: '#00d8ff',
    capsuleInk: '#7ef9ff',
    glowAlpha: 0.50,
  },
};

function pickStr(src: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = src[k];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function pickNum(src: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = src[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

function parseRgb(color: string): [number, number, number] | null {
  const s = color.trim();
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
    }
    return null;
  }
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (m) {
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  return null;
}

function relativeLuminance(rgb: [number, number, number]): number {
  const toLin = (c: number) => {
    const n = Math.max(0, Math.min(255, c)) / 255;
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(rgb[0]) + 0.7152 * toLin(rgb[1]) + 0.0722 * toLin(rgb[2]);
}

function isDarkSurface(color: string, fallbackDark: boolean): boolean {
  const rgb = parseRgb(color);
  if (!rgb) return fallbackDark;
  return relativeLuminance(rgb) < 0.35;
}

function withAlpha(color: string, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  const rgb = parseRgb(color);
  if (rgb) {
    return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${Number(a.toFixed(3))})`;
  }
  return `color-mix(in srgb, ${color} ${Math.round(a * 100)}%, transparent)`;
}

function blendRgb(baseColor: string, targetColor: string, ratio: number): string {
  const a = parseRgb(baseColor);
  const b = parseRgb(targetColor);
  if (!a || !b) return baseColor;
  const t = Math.max(0, Math.min(1, ratio));
  const r = Math.round(a[0] + (b[0] - a[0]) * t);
  const g = Math.round(a[1] + (b[1] - a[1]) * t);
  const bl = Math.round(a[2] + (b[2] - a[2]) * t);
  return `rgb(${r}, ${g}, ${bl})`;
}

/**
 * Merges a backend-compiled `blueprint.theme.resolvedPalette` onto the archetype's
 * high-craft defaults so both CSS custom properties and Canvas 2D Hydro Engine
 * stay 100% in sync without ever breaking contrast.
 */
export function resolveCockpitPalette(
  archetype: CockpitThemeArchetype,
  overrides?: ResolvedPaletteInput | null,
): CockpitThemePalette {
  const base = THEME_DEFAULT_PALETTES[archetype] ?? THEME_DEFAULT_PALETTES.rhine;
  if (!overrides) return { ...base };

  const src = overrides as Record<string, unknown>;
  const bgCanvas = pickStr(src, ['bgCanvas', 'bg', 'background']) ?? base.bgCanvas;
  const bgSurface = pickStr(src, ['bgSurface', 'bg2', 'surface']) ?? base.bgSurface;
  const bgPanel = pickStr(src, ['bgOverlay', 'bgPanel', 'panel', 'glass']) ?? base.bgPanel;
  const bgPanelStrong =
    pickStr(src, ['bgElevated', 'bgPanelStrong', 'panelStrong', 'glassStrong']) ??
    base.bgPanelStrong;
  const inkPrimary = pickStr(src, ['textPrimary', 'inkPrimary', 'ink', 'text']) ?? base.inkPrimary;
  const accent = pickStr(src, ['accentPrimary', 'accent', 'primary', 'brandAccent']) ?? base.accent;
  const critical =
    pickStr(src, ['statusCritical', 'critical', 'danger', 'sevCritical']) ?? base.sevCritical;
  const warn = pickStr(src, ['statusWarn', 'warn', 'warning', 'sevWarn']) ?? base.sevWarn;
  const ok = pickStr(src, ['statusOk', 'ok', 'success', 'sevOk']) ?? base.sevOk;
  const info =
    pickStr(src, ['statusInfo', 'info', 'sevInfo', 'accentSecondary', 'accent2']) ?? base.sevInfo;

  const darkDefault = archetype === 'atc' || archetype === 'wandering';
  const dark = isDarkSurface(bgCanvas, darkDefault);

  const defaultCapsuleBg = dark ? bgCanvas : inkPrimary;
  const defaultCapsuleInk = dark ? accent : bgPanelStrong;
  const defaultGlowAlpha = dark
    ? Math.min(0.52, Math.max(0.42, base.glowAlpha))
    : Math.min(0.16, base.glowAlpha);

  return {
    bgCanvas,
    bgSurface,
    bgPanel,
    bgPanelStrong,
    inkPrimary,
    inkSecondary: pickStr(src, ['textSecondary', 'inkSecondary', 'ink2']) ?? base.inkSecondary,
    inkMuted: pickStr(src, ['textMuted', 'inkMuted', 'ink3', 'muted']) ?? base.inkMuted,
    borderSubtle: pickStr(src, ['borderSubtle', 'border', 'hairline']) ?? base.borderSubtle,
    borderStrong: pickStr(src, ['borderStrong', 'borderActive']) ?? base.borderStrong,
    accent,
    accent2: pickStr(src, ['accentSecondary', 'accent2', 'secondary']) ?? base.accent2,
    accentInk: pickStr(src, ['accentOnPrimary', 'accentInk', 'onAccent']) ?? base.accentInk,
    signal: pickStr(src, ['signal', 'accentSecondary', 'statusWarn']) ?? base.signal,
    sevOk: ok,
    sevInfo: info,
    sevWarn: warn,
    sevCritical: critical,
    trackMain: pickStr(src, ['trackMain', 'pipeMain']) ?? accent,
    trackMainCore: pickStr(src, ['trackMainCore', 'pipeCore']) ?? base.trackMainCore,
    trackFork:
      pickStr(src, ['trackFork', 'pipeFork']) ?? pickStr(src, ['accentSecondary']) ?? base.trackFork,
    trackMerge: pickStr(src, ['trackMerge', 'pipeMerge']) ?? base.trackMerge,
    trackSkip: pickStr(src, ['trackSkip', 'pipeSkip']) ?? ok,
    trackJump: pickStr(src, ['trackJump', 'pipeJump']) ?? critical,
    trackSideTap: pickStr(src, ['trackSideTap', 'pipeSideTap', 'tap']) ?? warn,
    capsuleBg: pickStr(src, ['capsuleBg', 'payloadBg']) ?? defaultCapsuleBg,
    capsuleBorder: pickStr(src, ['capsuleBorder', 'payloadBorder']) ?? accent,
    capsuleInk: pickStr(src, ['capsuleInk', 'payloadInk']) ?? defaultCapsuleInk,
    glowAlpha: pickNum(src, ['glowAlpha', 'bloomOpacity']) ?? defaultGlowAlpha,
  };
}

/**
 * Converts a resolved palette (or raw `blueprint.theme.resolvedPalette`) into
 * a complete, polarity-consistent set of inline CSS custom property overrides
 * (including rail, well, hover, chip, inverse ink, washes, floor radial, pipes,
 * and grid lines) so light/dark polarity overrides never clash with theme defaults.
 */
export function paletteToCssVars(
  archetype: CockpitThemeArchetype,
  overrides?: ResolvedPaletteInput | null,
): CSSProperties {
  if (!overrides) return {};
  const p = resolveCockpitPalette(archetype, overrides);
  const src = overrides as Record<string, unknown>;
  const darkDefault = archetype === 'atc' || archetype === 'wandering';
  const dark = isDarkSurface(p.bgCanvas, darkDefault);

  const bgRail = dark
    ? withAlpha(blendRgb(p.bgCanvas, p.bgSurface, 0.55), 0.94)
    : blendRgb(p.bgSurface, p.bgPanelStrong, 0.45);
  const bgWell = dark
    ? withAlpha(blendRgb(p.bgCanvas, p.bgSurface, 0.35), 0.88)
    : blendRgb(p.bgCanvas, p.bgPanelStrong, 0.35);
  const bgPanelHover = dark
    ? blendRgb(p.bgPanelStrong, '#ffffff', 0.08)
    : blendRgb(p.bgPanelStrong, '#ffffff', 0.65);
  const bgChip = dark
    ? withAlpha(p.accent, 0.08)
    : withAlpha(p.inkPrimary, 0.048);
  const bgTicker = dark ? p.bgCanvas : p.inkPrimary;
  const inkTicker = dark ? p.inkSecondary : p.bgPanelStrong;
  const inkInverse = dark ? p.bgCanvas : p.bgPanelStrong;
  const inkFaint = withAlpha(p.inkPrimary, dark ? 0.38 : 0.40);
  const rimHighlight = dark ? withAlpha(p.accent, 0.12) : 'rgba(255, 255, 255, 0.94)';
  const floorRadial = dark
    ? `radial-gradient(ellipse 68% 60% at 55% 58%, ${withAlpha(p.accent, 0.09)}, ${withAlpha(p.bgSurface, 0.90)} 56%, ${p.bgCanvas} 100%)`
    : `radial-gradient(ellipse 78% 68% at 54% 52%, ${withAlpha(p.bgPanelStrong, 0.95)}, ${withAlpha(p.bgCanvas, 0.78)} 66%, ${withAlpha(p.bgSurface, 0.88)} 100%)`;
  const gridLine =
    pickStr(src, ['gridLine']) ??
    (dark ? withAlpha(p.accent, 0.055) : withAlpha(p.inkPrimary, 0.045));
  const gridDot = dark ? withAlpha(p.accent, 0.15) : withAlpha(p.inkPrimary, 0.12);
  const shadowPanel = dark
    ? '0 8px 24px rgba(0, 0, 0, 0.56)'
    : '0 1px 2px rgba(23, 21, 20, 0.04), 0 6px 18px rgba(23, 21, 20, 0.045)';
  const shadowActive = dark
    ? `0 0 22px ${withAlpha(p.accent, 0.24)}, 0 0 0 1px ${p.accent}`
    : `0 6px 20px ${withAlpha(p.accent, 0.13)}, 0 0 0 1px ${p.accent}`;

  return {
    colorScheme: dark ? 'dark' : 'light',
    '--ck-bg-canvas': p.bgCanvas,
    '--ck-bg-surface': p.bgSurface,
    '--ck-bg-panel': p.bgPanel,
    '--ck-bg-panel-strong': p.bgPanelStrong,
    '--ck-bg-panel-hover': bgPanelHover,
    '--ck-bg-rail': bgRail,
    '--ck-bg-well': bgWell,
    '--ck-bg-chip': bgChip,
    '--ck-bg-ticker': bgTicker,
    '--ck-floor-radial': floorRadial,
    '--ck-ink-primary': p.inkPrimary,
    '--ck-ink-secondary': p.inkSecondary,
    '--ck-ink-muted': p.inkMuted,
    '--ck-ink-faint': inkFaint,
    '--ck-ink-inverse': inkInverse,
    '--ck-ink-ticker': inkTicker,
    '--ck-border-subtle': p.borderSubtle,
    '--ck-border-strong': p.borderStrong,
    '--ck-rim-highlight': rimHighlight,
    '--ck-shadow-panel': shadowPanel,
    '--ck-shadow-active': shadowActive,
    '--ck-scroll-thumb': dark ? withAlpha(p.accent, 0.28) : withAlpha(p.inkPrimary, 0.20),
    '--ck-accent': p.accent,
    '--ck-accent-2': p.accent2,
    '--ck-accent-wash': withAlpha(p.accent, dark ? 0.15 : 0.11),
    '--ck-accent-ink': p.accentInk,
    '--ck-signal': p.signal,
    '--ck-signal-wash': withAlpha(p.signal, dark ? 0.16 : 0.11),
    '--ck-sev-ok': p.sevOk,
    '--ck-sev-ok-wash': withAlpha(p.sevOk, dark ? 0.15 : 0.11),
    '--ck-sev-info': p.sevInfo,
    '--ck-sev-info-wash': withAlpha(p.sevInfo, dark ? 0.15 : 0.10),
    '--ck-sev-warn': p.sevWarn,
    '--ck-sev-warn-wash': withAlpha(p.sevWarn, dark ? 0.16 : 0.12),
    '--ck-sev-critical': p.sevCritical,
    '--ck-sev-critical-wash': withAlpha(p.sevCritical, dark ? 0.20 : 0.11),
    '--ck-sev-neutral': p.inkMuted,
    '--ck-sev-neutral-wash': withAlpha(p.inkPrimary, dark ? 0.08 : 0.06),
    '--ck-grid-dot': gridDot,
    '--ck-grid-line': gridLine,
    '--ck-pipe-wall': dark ? withAlpha(p.accent, 0.22) : withAlpha(p.inkPrimary, 0.15),
    '--ck-pipe-cavity': dark ? withAlpha(p.accent, 0.06) : withAlpha(p.bgPanelStrong, 0.88),
    '--ck-pipe-guide': dark ? withAlpha(p.accent, 0.24) : withAlpha(p.inkPrimary, 0.20),
    '--ck-pipe-hydrated': withAlpha(p.accent, dark ? 0.26 : 0.21),
    '--ck-track-main': p.trackMain,
    '--ck-track-main-core': p.trackMainCore,
    '--ck-track-fork': p.trackFork,
    '--ck-track-merge': p.trackMerge,
    '--ck-track-skip': p.trackSkip,
    '--ck-track-jump': p.trackJump,
    '--ck-track-side-tap': p.trackSideTap,
    '--ck-capsule-bg': p.capsuleBg,
    '--ck-capsule-border': p.capsuleBorder,
    '--ck-capsule-ink': p.capsuleInk,
    '--ck-glow-alpha': String(p.glowAlpha),
    '--ck-aura-fill': withAlpha(p.accent, dark ? 0.20 : 0.11),
    '--ck-marquee-bg': withAlpha(p.accent, dark ? 0.12 : 0.09),
    '--ck-marquee-border': withAlpha(p.accent, dark ? 0.86 : 0.78),
    '--ck-select-ring': p.accent,
    '--ck-select-glow': dark
      ? `0 0 0 2px ${withAlpha(p.accent, 0.42)}, 0 0 22px ${withAlpha(p.accent, 0.24)}`
      : `0 0 0 2px ${withAlpha(p.accent, 0.32)}, 0 6px 18px ${withAlpha(p.accent, 0.15)}`,
    '--ck-macro-bezel': dark ? withAlpha(p.accent, 0.52) : withAlpha(p.inkPrimary, 0.38),
    '--ck-macro-header-bg': dark ? withAlpha(p.accent, 0.095) : withAlpha(p.inkPrimary, 0.055),
    '--ck-enclosure-border': withAlpha(p.accent, 0.48),
    '--ck-enclosure-bg': withAlpha(p.accent, dark ? 0.05 : 0.042),
    '--ck-enclosure-label': p.accent,
    '--ck-minimap-bg': dark
      ? withAlpha(blendRgb(p.bgCanvas, p.bgSurface, 0.4), 0.92)
      : withAlpha(p.bgPanelStrong, 0.95),
    '--ck-minimap-viewport': withAlpha(p.accent, 0.24),
  } as CSSProperties;
}

export interface CockpitFrameProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  variant?: CockpitFrameVariant;
  attention?: CockpitAttention;
  theme?: CockpitThemeArchetype;
  title?: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  active?: boolean;
  excited?: boolean;
  as?: 'div' | 'section' | 'aside' | 'article' | 'header';
  bodyClassName?: string;
  bodyStyle?: CSSProperties;
  ref?: Ref<HTMLElement>;
}

/**
 * Unified structural shell for all Cockpit panels, flow cards, centerpiece cavities,
 * bottom dock modules, and critical intercept alerts.
 *
 * Physical geometry morphs automatically according to the active `[data-cockpit-theme]`:
 * - `atc` / `wandering`: 45° chamfered corner HUD bezel + crisp corner ticks + guarded phosphor glow
 * - `editorial`: sharp 0px corners, 3px heavy ink top rule, zero sci-fi brackets
 * - `rhine`: Swiss architectural 1px precision frame + subtle `+` registration crosshairs
 */
export function CockpitFrame({
  variant = 'panel',
  attention = 'flow',
  theme,
  title,
  subtitle,
  badge,
  actions,
  active,
  excited,
  as = 'div',
  className,
  bodyClassName,
  bodyStyle,
  children,
  ref,
  ...rest
}: CockpitFrameProps) {
  const Tag = as;
  const hasHeader = Boolean(title || subtitle || badge || actions);
  const showChamferOverlay = variant !== 'dock';
  const chamferPx = variant === 'card' ? 8 : 11;
  const strokeColor =
    attention === 'critical'
      ? 'var(--ck-sev-critical)'
      : attention === 'hero' || active
        ? 'var(--ck-accent)'
        : 'var(--ck-border-strong)';

  const mergedClassName = className ? `ck-frame ${className}` : 'ck-frame';

  return (
    <Tag
      ref={ref as never}
      className={mergedClassName}
      data-variant={variant}
      data-attention={attention}
      data-cockpit-theme={theme}
      data-active={active ? 'true' : undefined}
      data-excited={excited ? 'true' : undefined}
      {...rest}
    >
      {variant === 'alert' && <div className="ck-frame-hazard" aria-hidden="true" />}

      {/* Theme-reactive HUD corner brackets & Rhine Swiss crosshairs */}
      {showChamferOverlay && (
        <div className="ck-frame-bezel" aria-hidden="true">
          <span className="ck-frame-tick-tl" />
          <span className="ck-frame-tick-br" />
          <span className="ck-frame-cross-tl">+</span>
          <span className="ck-frame-cross-br">+</span>
        </div>
      )}

      {/* Subtle diagonal chamfer edge highlight for atc / wandering HUD themes */}
      {showChamferOverlay && (
        <svg
          className="ck-frame-chamfer-svg"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <line
            x1={`calc(100% - ${chamferPx}px)`}
            y1="0"
            x2="100%"
            y2={`${chamferPx}px`}
            stroke={strokeColor}
            strokeWidth="1.5"
          />
          <line
            x1="0"
            y1={`calc(100% - ${chamferPx}px)`}
            x2={`${chamferPx}px`}
            y2="100%"
            stroke={strokeColor}
            strokeWidth="1.5"
          />
        </svg>
      )}

      {hasHeader && (
        <div className="ck-frame-head">
          <div className="ck-frame-title-group">
            {badge}
            {title && <span className="ck-frame-title">{title}</span>}
            {subtitle && <span className="ck-frame-subtitle">{subtitle}</span>}
          </div>
          {actions && <div className="ck-frame-actions">{actions}</div>}
        </div>
      )}

      {hasHeader ? (
        <div
          className={bodyClassName ? `ck-frame-body ${bodyClassName}` : 'ck-frame-body'}
          style={bodyStyle}
        >
          {children}
        </div>
      ) : (
        children
      )}
    </Tag>
  );
}

export default CockpitFrame;

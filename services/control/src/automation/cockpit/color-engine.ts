/**
 * Deterministic OKLCH/sRGB contrast-safe color engine for Operations Cockpit themes.
 * Guarantees WCAG AA >= 4.5:1 text contrast for textPrimary and textSecondary on bgSurface.
 */
import { AutomationCockpit } from "@reinlab/contracts";

type Rgb = { r: number; g: number; b: number };
type Oklch = { l: number; c: number; h: number };

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function parseHex(hex: string): Rgb | null {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

export function formatHex({ r, g, b }: Rgb): string {
  const toHex = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function srgbToLinear(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c: number): number {
  const v = clamp(c, 0, 1);
  const s = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  return clamp(Math.round(s * 255), 0, 255);
}

export function relativeLuminance(hex: string): number {
  const rgb = parseHex(hex);
  if (!rgb) return 0;
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function wcagContrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

function rgbToOklch(rgb: Rgb): Oklch {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const b_ = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;

  const C = Math.sqrt(a * a + b_ * b_);
  const H = C < 1e-6 ? 0 : ((Math.atan2(b_, a) * 180) / Math.PI + 360) % 360;
  return { l: clamp(L, 0, 1), c: Math.max(0, C), h: H };
}

function oklchToRgb({ l, c, h }: Oklch): Rgb {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b_ = c * Math.sin(rad);

  const l_ = l + 0.3963377774 * a + 0.2158037573 * b_;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b_;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b_;

  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;

  const r = +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const b = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;

  return {
    r: linearToSrgb(r),
    g: linearToSrgb(g),
    b: linearToSrgb(b),
  };
}

function hexToRgba(hex: string, alpha: number): string {
  const rgb = parseHex(hex) ?? { r: 56, g: 189, b: 248 };
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${clamp(alpha, 0, 1).toFixed(2)})`;
}

function ensureContrast(fgHex: string, bgHex: string, minRatio: number): string {
  if (wcagContrastRatio(fgHex, bgHex) >= minRatio) return fgHex;
  const fgRgb = parseHex(fgHex);
  if (!fgRgb) return relativeLuminance(bgHex) < 0.35 ? "#f8fafc" : "#0f172a";
  const bgLum = relativeLuminance(bgHex);
  const goLighter = bgLum < 0.35;
  const base = rgbToOklch(fgRgb);
  let best = fgHex;
  let bestRatio = wcagContrastRatio(fgHex, bgHex);
  for (let step = 1; step <= 40; step += 1) {
    const t = step / 40;
    const nextL = goLighter
      ? base.l + (0.98 - base.l) * t
      : base.l * (1 - t);
    const nextC = base.c * (1 - t * 0.45);
    const candidate = formatHex(oklchToRgb({ l: nextL, c: nextC, h: base.h }));
    const ratio = wcagContrastRatio(candidate, bgHex);
    if (ratio > bestRatio) {
      best = candidate;
      bestRatio = ratio;
    }
    if (ratio >= minRatio) return candidate;
  }
  return bestRatio >= minRatio ? best : goLighter ? "#f8fafc" : "#090d14";
}

function pickOnColor(bgHex: string): string {
  const dark = "#090d14";
  const light = "#f8fafc";
  return wcagContrastRatio(dark, bgHex) >= wcagContrastRatio(light, bgHex) ? dark : light;
}

const NAMED_ACCENT_MOODS: Record<string, string> = {
  amber: "#f59e0b",
  cyan: "#22d3ee",
  crimson: "#ef4444",
  emerald: "#10b981",
  indigo: "#6366f1",
  violet: "#8b5cf6",
  teal: "#14b8a6",
  coral: "#ea580c",
  rose: "#f43f5e",
  gold: "#eab308",
  cobalt: "#3b82f6",
  lime: "#84cc16",
  emerald_radar: "#00ff88",
  vermilion_press: "#c2410c",
  rhine_amber: "#e06014",
  moss_crimson: "#ef4444",
  ice_cyan: "#22d3ee",
};

type BasePaletteTokens = {
  bgCanvas: string;
  bgSurface: string;
  bgElevated: string;
  bgOverlay: string;
  borderSubtle: string;
  borderStrong: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accentPrimary: string;
  accentSecondary: string;
  statusOk: string;
  statusWarn: string;
  statusCritical: string;
  statusInfo: string;
  gridLine: string;
};

const BASE_PALETTES: Record<
  AutomationCockpit.ThemeArchetype,
  Record<AutomationCockpit.ThemePolarity, BasePaletteTokens>
> = {
  atc: {
    dark: {
      bgCanvas: "#030a08",
      bgSurface: "#06130f",
      bgElevated: "#0a1e18",
      bgOverlay: "rgba(3, 10, 8, 0.90)",
      borderSubtle: "rgba(0, 255, 136, 0.16)",
      borderStrong: "rgba(0, 255, 136, 0.40)",
      textPrimary: "#dcfce7",
      textSecondary: "#86efac",
      textMuted: "#4d9b72",
      accentPrimary: "#00ff88",
      accentSecondary: "#00d8ff",
      statusOk: "#00ff88",
      statusWarn: "#fbbf24",
      statusCritical: "#ff4d6d",
      statusInfo: "#00d8ff",
      gridLine: "rgba(0, 255, 136, 0.09)",
    },
    light: {
      bgCanvas: "#edf4f9",
      bgSurface: "#f8fbfd",
      bgElevated: "#ffffff",
      bgOverlay: "rgba(237, 244, 249, 0.90)",
      borderSubtle: "rgba(14, 116, 144, 0.16)",
      borderStrong: "rgba(14, 116, 144, 0.38)",
      textPrimary: "#0c1d2c",
      textSecondary: "#2c4c66",
      textMuted: "#54728a",
      accentPrimary: "#0284c7",
      accentSecondary: "#0e7490",
      statusOk: "#059669",
      statusWarn: "#b45309",
      statusCritical: "#dc2626",
      statusInfo: "#2563eb",
      gridLine: "rgba(14, 116, 144, 0.10)",
    },
  },
  editorial: {
    light: {
      bgCanvas: "#f5f1e8",
      bgSurface: "#fdfbf7",
      bgElevated: "#ffffff",
      bgOverlay: "rgba(245, 241, 232, 0.92)",
      borderSubtle: "rgba(28, 25, 23, 0.12)",
      borderStrong: "rgba(28, 25, 23, 0.28)",
      textPrimary: "#191715",
      textSecondary: "#4b453e",
      textMuted: "#6f675d",
      accentPrimary: "#c2410c",
      accentSecondary: "#0f766e",
      statusOk: "#15803d",
      statusWarn: "#b45309",
      statusCritical: "#b91c1c",
      statusInfo: "#1d4ed8",
      gridLine: "rgba(28, 25, 23, 0.08)",
    },
    dark: {
      bgCanvas: "#14110f",
      bgSurface: "#1e1a16",
      bgElevated: "#29231e",
      bgOverlay: "rgba(20, 17, 15, 0.90)",
      borderSubtle: "rgba(245, 235, 220, 0.12)",
      borderStrong: "rgba(245, 235, 220, 0.28)",
      textPrimary: "#f5ede1",
      textSecondary: "#c9bba8",
      textMuted: "#968775",
      accentPrimary: "#f97316",
      accentSecondary: "#2dd4bf",
      statusOk: "#4ade80",
      statusWarn: "#fbbf24",
      statusCritical: "#fb7185",
      statusInfo: "#60a5fa",
      gridLine: "rgba(245, 235, 220, 0.08)",
    },
  },
  rhine: {
    dark: {
      bgCanvas: "#0a1016",
      bgSurface: "#111922",
      bgElevated: "#182330",
      bgOverlay: "rgba(10, 16, 22, 0.88)",
      borderSubtle: "rgba(148, 163, 184, 0.16)",
      borderStrong: "rgba(148, 163, 184, 0.34)",
      textPrimary: "#e8f0f7",
      textSecondary: "#9fb3c8",
      textMuted: "#6f859b",
      accentPrimary: "#14b8a6",
      accentSecondary: "#60a5fa",
      statusOk: "#2dd4bf",
      statusWarn: "#f59e0b",
      statusCritical: "#f43f5e",
      statusInfo: "#38bdf8",
      gridLine: "rgba(148, 163, 184, 0.10)",
    },
    light: {
      bgCanvas: "#efede8",
      bgSurface: "#f7f5f0",
      bgElevated: "#fbfaf7",
      bgOverlay: "rgba(252, 251, 248, 0.92)",
      borderSubtle: "rgba(23, 21, 20, 0.12)",
      borderStrong: "rgba(23, 21, 20, 0.28)",
      textPrimary: "#171514",
      textSecondary: "#47433e",
      textMuted: "#6f6a63",
      accentPrimary: "#e06014",
      accentSecondary: "#2b7a57",
      statusOk: "#1e7a52",
      statusWarn: "#b45309",
      statusCritical: "#c82333",
      statusInfo: "#1d4ed8",
      gridLine: "rgba(23, 21, 20, 0.08)",
    },
  },
  wandering: {
    dark: {
      bgCanvas: "#0e0c09",
      bgSurface: "#17130e",
      bgElevated: "#221c14",
      bgOverlay: "rgba(14, 12, 9, 0.90)",
      borderSubtle: "rgba(245, 158, 11, 0.18)",
      borderStrong: "rgba(245, 158, 11, 0.42)",
      textPrimary: "#f7efe4",
      textSecondary: "#cfc0aa",
      textMuted: "#94846d",
      accentPrimary: "#f59e0b",
      accentSecondary: "#fb923c",
      statusOk: "#4ade80",
      statusWarn: "#facc15",
      statusCritical: "#ef4444",
      statusInfo: "#38bdf8",
      gridLine: "rgba(245, 158, 11, 0.10)",
    },
    light: {
      bgCanvas: "#f6f1e6",
      bgSurface: "#fffcf6",
      bgElevated: "#ffffff",
      bgOverlay: "rgba(246, 241, 230, 0.92)",
      borderSubtle: "rgba(180, 83, 9, 0.16)",
      borderStrong: "rgba(180, 83, 9, 0.36)",
      textPrimary: "#1c1712",
      textSecondary: "#4d4033",
      textMuted: "#756553",
      accentPrimary: "#b45309",
      accentSecondary: "#c2410c",
      statusOk: "#15803d",
      statusWarn: "#a16207",
      statusCritical: "#dc2626",
      statusInfo: "#0369a1",
      gridLine: "rgba(180, 83, 9, 0.09)",
    },
  },
};

export function defaultThemeForArchetype(archetype: AutomationCockpit.ThemeArchetype): {
  archetype: AutomationCockpit.ThemeArchetype;
  polarity: AutomationCockpit.ThemePolarity;
  density: AutomationCockpit.ThemeDensity;
  motion: AutomationCockpit.ThemeMotion;
} {
  switch (archetype) {
    case "atc":
      return {
        archetype: "atc",
        polarity: "dark",
        density: "war_room",
        motion: "relay_step",
      };
    case "editorial":
      return {
        archetype: "editorial",
        polarity: "light",
        density: "editorial_calm",
        motion: "hydro_glide",
      };
    case "wandering":
      return {
        archetype: "wandering",
        polarity: "dark",
        density: "war_room",
        motion: "relay_step",
      };
    case "rhine":
    default:
      return {
        archetype: "rhine",
        polarity: "light",
        density: "balanced",
        motion: "crisp_spring",
      };
  }
}

export function derivePalette(input: {
  archetype: AutomationCockpit.ThemeArchetype;
  polarity: AutomationCockpit.ThemePolarity;
  accentMood?: string;
}): AutomationCockpit.ResolvedPalette {
  const base = BASE_PALETTES[input.archetype][input.polarity];
  let accentPrimary = base.accentPrimary;
  let accentSecondary = base.accentSecondary;

  if (input.accentMood && input.accentMood.trim()) {
    const key = input.accentMood.trim().toLowerCase();
    const resolvedHex = NAMED_ACCENT_MOODS[key] ?? (parseHex(key) ? `#${key.replace(/^#/, "")}` : null);
    if (resolvedHex) {
      accentPrimary = ensureContrast(resolvedHex, base.bgSurface, 3.2);
      const rgb = parseHex(accentPrimary)!;
      const oklch = rgbToOklch(rgb);
      const secCandidate = formatHex(
        oklchToRgb({
          l: oklch.l,
          c: clamp(oklch.c * 0.9, 0.05, 0.24),
          h: (oklch.h + 28) % 360,
        }),
      );
      accentSecondary = ensureContrast(secCandidate, base.bgSurface, 3.0);
    }
  } else {
    accentPrimary = ensureContrast(accentPrimary, base.bgSurface, 3.2);
    accentSecondary = ensureContrast(accentSecondary, base.bgSurface, 3.0);
  }

  const textPrimary = ensureContrast(base.textPrimary, base.bgSurface, 7.0);
  const textSecondary = ensureContrast(base.textSecondary, base.bgSurface, 4.6);
  const textMuted = ensureContrast(base.textMuted, base.bgSurface, 3.2);
  const statusOk = ensureContrast(base.statusOk, base.bgSurface, 3.2);
  const statusWarn = ensureContrast(base.statusWarn, base.bgSurface, 3.2);
  const statusCritical = ensureContrast(base.statusCritical, base.bgSurface, 3.2);
  const statusInfo = ensureContrast(base.statusInfo, base.bgSurface, 3.2);
  const accentOnPrimary = pickOnColor(accentPrimary);

  const contrastRatioPrimary = wcagContrastRatio(textPrimary, base.bgSurface);
  const contrastRatioSecondary = wcagContrastRatio(textSecondary, base.bgSurface);

  return AutomationCockpit.ResolvedPalette.parse({
    bgCanvas: base.bgCanvas,
    bgSurface: base.bgSurface,
    bgElevated: base.bgElevated,
    bgOverlay: base.bgOverlay,
    borderSubtle: base.borderSubtle,
    borderStrong: base.borderStrong,
    textPrimary,
    textSecondary,
    textMuted,
    accentPrimary,
    accentSecondary,
    accentOnPrimary,
    statusOk,
    statusWarn,
    statusCritical,
    statusInfo,
    gridLine: base.gridLine,
    xrayGlow: hexToRgba(accentPrimary, input.polarity === "dark" ? 0.34 : 0.22),
    contrastRatioPrimary,
    contrastRatioSecondary,
  });
}

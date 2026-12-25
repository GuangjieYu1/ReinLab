import { Easing } from 'remotion';

/**
 * Rhine Lab Swiss-Industrial OS design tokens — derived directly from live ReinLab UI.
 * Disciplined obsidian / warm alabaster / Rhine orange / verified emerald palette.
 */
export const TOKENS = {
  obsidian: '#0A0B0D',
  charcoal: '#14161A',
  slate: '#1F2229',
  alabaster: '#F4F3EE',
  paper: '#FAF9F5',
  ink: '#111214',
  inkSoft: '#494C54',
  muted: '#7B7E86',
  orange: '#FF6A00',
  orangeBright: '#FF852E',
  orangeSoft: 'rgba(255, 106, 0, 0.16)',
  emerald: '#16A34A',
  emeraldBright: '#22C55E',
  emeraldSoft: 'rgba(22, 163, 74, 0.18)',
  hairlineDark: 'rgba(255, 255, 255, 0.15)',
  hairlineLight: 'rgba(17, 18, 20, 0.13)',
  scrimDark: 'rgba(10, 11, 13, 0.72)',
  scrimHeavy: 'rgba(10, 11, 13, 0.84)',
} as const;

export const FONTS = {
  sans: '".SF NS", "PingFang SC", "Hiragino Sans GB", "Helvetica Neue", Arial, sans-serif',
  mono: '".SF NS Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
} as const;

export const EASE = {
  outExpo: Easing.bezier(0.16, 1, 0.3, 1),
  heavyOut: Easing.bezier(0.12, 0.9, 0.2, 1),
  inOutCubic: Easing.bezier(0.65, 0, 0.35, 1),
  camSmooth: Easing.bezier(0.33, 0, 0.15, 1),
  springFly: Easing.bezier(0.34, 1.38, 0.44, 1),
  crane: Easing.bezier(0.3, 0, 0.2, 1),
  outCubic: Easing.out(Easing.cubic),
  inOutQuad: Easing.inOut(Easing.quad),
} as const;

export const CLAMP = {
  extrapolateLeft: 'clamp' as const,
  extrapolateRight: 'clamp' as const,
};

export const SCREENS = {
  entryAperture: 'showdown/screens/00-entry-aperture.png',
  archiveWall: 'showdown/screens/00-archive-wall.png',
  rschSwarm: 'showdown/screens/01-rsch-swarm.png',
  rschMaster: 'showdown/screens/01-rsch-master.png',
  rschVault: 'showdown/screens/01-rsch-vault.png',
  currScout: 'showdown/screens/02-curr-scout.png',
  currSkillmap: 'showdown/screens/02-curr-skillmap.png',
  currDeeplearn: 'showdown/screens/02-curr-deeplearn.png',
  currInteractive: 'showdown/screens/02-curr-interactive.png',
  crtvWorld: 'showdown/screens/03-crtv-world.png',
  crtv3dDirector: 'showdown/screens/03-crtv-3d-director.png',
  crtvVault: 'showdown/screens/03-crtv-vault.png',
  explMap: 'showdown/screens/04-expl-map.png',
  explWhitebox: 'showdown/screens/04-expl-whitebox.png',
  explReview: 'showdown/screens/04-expl-review.png',
  engrBlueprint: 'showdown/screens/05-engr-blueprint.png',
  engrKanban: 'showdown/screens/05-engr-kanban.png',
  engrPass: 'showdown/screens/05-engr-pass.png',
} as const;

export const CLIPS = {
  crtvShot1Final: 'showdown/clips/crtv-shot1-final-60fps.mp4',
  crtvShot4Final: 'showdown/clips/crtv-shot4-final-60fps.mp4',
  crtvShot5Final: 'showdown/clips/crtv-shot5-final-60fps.mp4',
  crtvShot6Final: 'showdown/clips/crtv-shot6-final-60fps.mp4',
  crtvShot6Previs: 'showdown/clips/crtv-shot6-previs-60fps.mp4',
  crtvShot7Final: 'showdown/clips/crtv-shot7-final-60fps.mp4',
  crtvShot8Previs: 'showdown/clips/crtv-shot8-previs-60fps.mp4',
  crtvShot8Final: 'showdown/clips/crtv-shot8-final-60fps.mp4',
  explDalianFlight: 'showdown/clips/expl-dalian-flight-60fps.mp4',
  engrExplainer: 'showdown/clips/engr-explainer-60fps.mp4',
} as const;

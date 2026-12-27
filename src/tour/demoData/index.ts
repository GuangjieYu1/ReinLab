// Walkthrough Demo Mode — Unified 10× Live Replay Registry & Adapter Factory
// Zero live backend requests, zero API cost, zero mutation of real user accounts.
import {
  createTourResearchBundle,
  RESEARCH_REPLAY_DURATION_MS,
  type TourResearchBundle,
} from './researchReplay';
import {
  createTourCurriculumAdapter,
  CURRICULUM_REPLAY_DURATION_MS,
  type TourCurriculumAdapter,
} from './curriculumReplay';
import {
  createTourExploreAdapter,
  EXPLORE_REPLAY_DURATION_MS,
  type TourExploreAdapter,
} from './exploreReplay';
import {
  createTourCreativeAdapter,
  CREATIVE_REPLAY_DURATION_MS,
  type TourCreativeAdapter,
} from './creativeReplay';

export type TourReplayBench = 'curriculum' | 'research' | 'exploration' | 'creative';

export const TOUR_REPLAY_DURATIONS_MS: Record<TourReplayBench, number> = {
  curriculum: CURRICULUM_REPLAY_DURATION_MS,
  research: RESEARCH_REPLAY_DURATION_MS,
  exploration: EXPLORE_REPLAY_DURATION_MS,
  creative: CREATIVE_REPLAY_DURATION_MS,
};

interface ActiveInstances {
  curriculum?: { dossierId: string; instance: TourCurriculumAdapter };
  research?: { dossierId: string; instance: TourResearchBundle };
  exploration?: { dossierId: string; instance: TourExploreAdapter };
  creative?: { dossierId: string; instance: TourCreativeAdapter };
}

const active: ActiveInstances = {};
const pendingReplays = new Set<TourReplayBench>();

function consumePending(bench: TourReplayBench, run: () => void) {
  if (!pendingReplays.has(bench)) return;
  pendingReplays.delete(bench);
  // Defer slightly so the live workbench finishes its initial mount/subscribe before events stream.
  setTimeout(run, 180);
}

export function getTourResearchBundle(dossierId: string): TourResearchBundle {
  const id = dossierId || 'mock-research-0';
  if (active.research && active.research.dossierId === id) {
    return active.research.instance;
  }
  active.research?.instance.dispose();
  const instance = createTourResearchBundle(id);
  active.research = { dossierId: id, instance };
  consumePending('research', () => instance.triggerReplay());
  return instance;
}

export function getTourCurriculumAdapter(dossierId: string): TourCurriculumAdapter {
  const id = dossierId || 'mock-curriculum-0';
  if (active.curriculum && active.curriculum.dossierId === id) {
    return active.curriculum.instance;
  }
  active.curriculum?.instance.dispose();
  const instance = createTourCurriculumAdapter(id);
  active.curriculum = { dossierId: id, instance };
  consumePending('curriculum', () => instance.triggerReplay());
  return instance;
}

export function getTourExploreAdapter(dossierId: string): TourExploreAdapter {
  const id = dossierId || 'mock-exploration-0';
  if (active.exploration && active.exploration.dossierId === id) {
    return active.exploration.instance;
  }
  const instance = createTourExploreAdapter(id);
  active.exploration = { dossierId: id, instance };
  consumePending('exploration', () => instance.triggerReplay());
  return instance;
}

export function getTourCreativeAdapter(dossierId: string): TourCreativeAdapter {
  const id = dossierId || 'mock-creative-0';
  if (active.creative && active.creative.dossierId === id) {
    return active.creative.instance;
  }
  const instance = createTourCreativeAdapter(id);
  active.creative = { dossierId: id, instance };
  consumePending('creative', () => instance.triggerReplay());
  return instance;
}

/**
 * Trigger the 10× fast-forward live event replay for one of the 4 flagship live workbenches.
 * Safe to invoke from Director.tsx, real UI actions, or window.__REINLAB_TOUR_REPLAY__(bench).
 * If the target workbench has not mounted yet, queues the replay to start immediately on mount.
 */
export function triggerTourReplay(bench: TourReplayBench): boolean {
  const hit = active[bench]?.instance;
  if (!hit) {
    pendingReplays.add(bench);
    return false;
  }
  pendingReplays.delete(bench);
  hit.triggerReplay();
  return true;
}

/** Reset one or all live replay adapters back to their rich completed showcase snapshot. */
export function resetTourReplay(bench?: TourReplayBench): void {
  if (bench) {
    pendingReplays.delete(bench);
    active[bench]?.instance.resetReplay();
    return;
  }
  pendingReplays.clear();
  active.curriculum?.instance.resetReplay();
  active.research?.instance.resetReplay();
  active.exploration?.instance.resetReplay();
  active.creative?.instance.resetReplay();
}

export {
  RESEARCH_REPLAY_DURATION_MS,
  CURRICULUM_REPLAY_DURATION_MS,
  EXPLORE_REPLAY_DURATION_MS,
  CREATIVE_REPLAY_DURATION_MS,
  type TourResearchBundle,
  type TourCurriculumAdapter,
  type TourExploreAdapter,
  type TourCreativeAdapter,
};

declare global {
  interface Window {
    __REINLAB_TOUR_REPLAY__?: (bench: TourReplayBench) => boolean;
  }
}

if (typeof window !== 'undefined') {
  window.__REINLAB_TOUR_REPLAY__ = triggerTourReplay;
}

import type { Automation } from "@reinlab/contracts";
import { hashCanonical, uuidFromSeed } from "../common";

export type AlertVote = {
  observationId: string;
  at: string;
  eventTime: string;
  score: number | null;
  hit: boolean | null;
  near?: boolean;
  recover?: boolean;
};

export type AlertStateSnapshot = {
  state: "OK" | "PENDING" | "FIRING" | "RESOLVED" | "FLAPPING_SUPPRESSED";
  votes: AlertVote[];
  counters: {
    recoverStreak: number;
    lastNotifiedDeviation: number;
    suppressedCount: number;
    transitionTimes: string[];
    processedObservationIds: string[];
  };
  lastSeen: string | null;
  lastNotify: string | null;
  lastDeviation: number | null;
  incidentId: string | null;
  policyHash: string;
};

export type NotificationIntent = {
  incidentId: string;
  kind: "open" | "escalate";
  observationId: string;
  at: string;
  eventTime: string;
  score: number;
  scoreValue: number;
  deviation: number;
  /** 触发时写出的事件/告警状态。 */
  triggerState: AlertStateSnapshot["state"];
};

export type FsmDecision = {
  observationId: string;
  eventTime: string;
  at: string;
  score: number | null;
  ruleId: string;
  entityKey: string;
  namespace: string;
  config: Automation.RuleEvalConfig;
};

export type FsmOutcome = {
  state: AlertStateSnapshot;
  skipped: boolean;
  hit: boolean | null;
  near: boolean;
  recover: boolean;
  deviation: number;
  effectiveHit: boolean;
  wouldNotify: boolean;
  notifications: NotificationIntent[];
  openedIncident: string | null;
  resolvedIncident: string | null;
  transitioned: boolean;
  previousState: AlertStateSnapshot["state"];
};

export function policyHashOf(config: Automation.RuleEvalConfig): string {
  return hashCanonical({
    ruleId: config.ruleId,
    direction: config.direction,
    threshold: config.threshold,
    recover: config.recover,
    nearMargin: config.nearMargin,
    policy: config.policy,
  });
}

export function emptyAlertState(policyHash: string): AlertStateSnapshot {
  return {
    state: "OK",
    votes: [],
    counters: {
      recoverStreak: 0,
      lastNotifiedDeviation: 0,
      suppressedCount: 0,
      transitionTimes: [],
      processedObservationIds: [],
    },
    lastSeen: null,
    lastNotify: null,
    lastDeviation: null,
    incidentId: null,
    policyHash,
  };
}

export function cloneAlertState(state: AlertStateSnapshot): AlertStateSnapshot {
  return {
    state: state.state,
    votes: state.votes.map((v) => ({ ...v })),
    counters: {
      recoverStreak: state.counters.recoverStreak,
      lastNotifiedDeviation: state.counters.lastNotifiedDeviation,
      suppressedCount: state.counters.suppressedCount,
      transitionTimes: [...state.counters.transitionTimes],
      processedObservationIds: [...state.counters.processedObservationIds],
    },
    lastSeen: state.lastSeen,
    lastNotify: state.lastNotify,
    lastDeviation: state.lastDeviation,
    incidentId: state.incidentId,
    policyHash: state.policyHash,
  };
}

function isHit(score: number, config: Automation.RuleEvalConfig): boolean {
  return config.direction === "high" ? score >= config.threshold : score <= config.threshold;
}

function isRecover(score: number, config: Automation.RuleEvalConfig): boolean {
  return config.direction === "high" ? score <= config.recover : score >= config.recover;
}

function deviationOf(score: number, config: Automation.RuleEvalConfig): number {
  return config.direction === "high" ? score - config.threshold : config.threshold - score;
}

export function evaluateAlertDecision(
  previous: AlertStateSnapshot | null,
  decision: FsmDecision,
): FsmOutcome {
  const policyHash = policyHashOf(decision.config);
  const state = previous ? cloneAlertState(previous) : emptyAlertState(policyHash);
  state.policyHash = policyHash;
  const config = decision.config;
  const { m, n, recoverCount, cooldownSec, flapWindowSec, maxTransitions } = config.policy;
  const notifications: NotificationIntent[] = [];
  const previousState = state.state;
  const resultBase: FsmOutcome = {
    state,
    skipped: false,
    hit: null,
    near: false,
    recover: false,
    deviation: 0,
    effectiveHit: false,
    wouldNotify: false,
    notifications,
    openedIncident: null,
    resolvedIncident: null,
    transitioned: false,
    previousState,
  };
  if (state.counters.processedObservationIds.includes(decision.observationId)) {
    return { ...resultBase, skipped: true };
  }
  state.counters.processedObservationIds.push(decision.observationId);
  if (state.counters.processedObservationIds.length > 500)
    state.counters.processedObservationIds.splice(
      0,
      state.counters.processedObservationIds.length - 500,
    );
  state.lastSeen = decision.eventTime;
  if (decision.score === null || !Number.isFinite(decision.score)) {
    // 未知不计票，源失败不恢复。
    return resultBase;
  }
  const score = decision.score;
  const hit = isHit(score, config);
  const recover = isRecover(score, config);
  const near = !hit && Math.abs(score - config.threshold) <= config.nearMargin;
  const deviation = hit ? deviationOf(score, config) : 0;
  const vote: AlertVote = {
    observationId: decision.observationId,
    at: decision.at,
    eventTime: decision.eventTime,
    score,
    hit,
    near,
    recover,
  };
  resultBase.hit = hit;
  resultBase.near = near;
  resultBase.recover = recover;
  resultBase.deviation = deviation;
  state.lastDeviation = hit ? deviation : null;

  const nowMs = new Date(decision.at).getTime();
  const pruneTransitions = () => {
    const cutoff = nowMs - flapWindowSec * 1000;
    state.counters.transitionTimes = state.counters.transitionTimes.filter(
      (t) => new Date(t).getTime() >= cutoff,
    );
  };
  pruneTransitions();
  const inCooldown = () =>
    state.lastNotify !== null &&
    nowMs - new Date(state.lastNotify).getTime() < cooldownSec * 1000;
  const newIncidentId = (obsId: string) =>
    uuidFromSeed(
      `incident:${decision.namespace}:${decision.ruleId}:${decision.entityKey}:${decision.eventTime}:${obsId}`,
    );

  if (state.state === "OK" || state.state === "RESOLVED") {
    if (hit) {
      state.votes = [vote];
      state.counters.recoverStreak = 0;
      if (m <= 1) {
        state.state = "FIRING";
      } else {
        state.state = "PENDING";
        state.counters.transitionTimes.push(decision.at);
      }
    } else if (!state.votes.length) {
      state.votes = [vote];
    } else {
      state.votes = [...state.votes, vote].slice(-n);
    }
  } else if (state.state === "PENDING") {
    state.votes = [...state.votes, vote].slice(-n);
    const hits = state.votes.filter((v) => v.hit === true).length;
    if (hit) {
      if (hits >= m) {
        // 防抖：窗口内触发/恢复转换过多，或再触发仍在冷却时，进入抑制态。
        if (
          state.counters.transitionTimes.length >= maxTransitions ||
          inCooldown()
        ) {
          state.state = "FLAPPING_SUPPRESSED";
          state.counters.suppressedCount += 1;
        } else {
          state.state = "FIRING";
          state.counters.recoverStreak = 0;
          state.counters.transitionTimes.push(decision.at);
          const incidentId = newIncidentId(decision.observationId);
          state.incidentId = incidentId;
          state.lastNotify = decision.at;
          state.counters.lastNotifiedDeviation = deviation;
          notifications.push({
            incidentId,
            kind: "open",
            observationId: decision.observationId,
            at: decision.at,
            eventTime: decision.eventTime,
            score,
            scoreValue: score,
            deviation,
            triggerState: "FIRING",
          });
          resultBase.openedIncident = incidentId;
        }
      }
    } else if (hits === 0) {
      state.state = "OK";
      state.counters.recoverStreak = 0;
      state.votes = [vote];
    }
  } else if (state.state === "FIRING") {
    if (hit) {
      state.votes = [...state.votes, vote].slice(-n);
      state.counters.recoverStreak = 0;
      const baseline = state.counters.lastNotifiedDeviation;
      const minPrecision = 1e-9;
      const doubled =
        baseline > 0
          ? deviation > baseline && deviation >= 2 * baseline
          : deviation >= minPrecision && deviation > baseline;
      if (doubled && state.incidentId) {
        state.lastNotify = decision.at;
        state.counters.lastNotifiedDeviation = deviation;
        notifications.push({
          incidentId: state.incidentId,
          kind: "escalate",
          observationId: decision.observationId,
          at: decision.at,
          eventTime: decision.eventTime,
          score,
          scoreValue: score,
          deviation,
          triggerState: "FIRING",
        });
      }
    } else if (recover) {
      state.counters.recoverStreak += 1;
      state.votes = [...state.votes, vote].slice(-n);
      if (state.counters.recoverStreak >= recoverCount) {
        state.state = "RESOLVED";
        state.counters.recoverStreak = 0;
        state.counters.transitionTimes.push(decision.at);
        const resolved = state.incidentId;
        state.incidentId = null;
        resultBase.resolvedIncident = resolved;
      }
    } else {
      state.counters.recoverStreak = 0;
      state.votes = [...state.votes, vote].slice(-n);
    }
  } else if (state.state === "FLAPPING_SUPPRESSED") {
    if (hit) {
      state.votes = [...state.votes, vote].slice(-n);
      const hits = state.votes.filter((v) => v.hit === true).length;
      const windowBelow = state.counters.transitionTimes.length < maxTransitions;
      if (windowBelow && !inCooldown() && hits >= m) {
        state.state = "FIRING";
        state.counters.recoverStreak = 0;
        state.counters.transitionTimes.push(decision.at);
        let incidentId = state.incidentId;
        let kind: "open" | "escalate" = "escalate";
        if (!incidentId) {
          incidentId = newIncidentId(decision.observationId);
          state.incidentId = incidentId;
          kind = "open";
          resultBase.openedIncident = incidentId;
        }
        state.lastNotify = decision.at;
        state.counters.lastNotifiedDeviation = deviation;
        notifications.push({
          incidentId,
          kind,
          observationId: decision.observationId,
          at: decision.at,
          eventTime: decision.eventTime,
          score,
          scoreValue: score,
          deviation,
          triggerState: "FIRING",
        });
      } else {
        state.counters.suppressedCount += 1;
      }
    } else if (recover) {
      state.counters.recoverStreak += 1;
      state.votes = [...state.votes, vote].slice(-n);
      if (state.counters.recoverStreak >= recoverCount) {
        state.counters.transitionTimes.push(decision.at);
        state.counters.recoverStreak = 0;
      }
    } else {
      state.counters.recoverStreak = 0;
      state.votes = [...state.votes, vote].slice(-n);
    }
  }

  pruneTransitions();
  const windowVotes = state.votes.slice(-n);
  const hits = windowVotes.filter((v) => v.hit === true).length;
  const effectiveHit = hit && hits >= m;
  resultBase.effectiveHit = effectiveHit;
  resultBase.wouldNotify = effectiveHit;
  resultBase.state = state;
  resultBase.transitioned = state.state !== previousState;
  return resultBase;
}

export function stateKey(ruleId: string, entityKey: string): string {
  return `${ruleId}\u0000${entityKey}`;
}

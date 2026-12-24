import { useMemo } from "react";
import ExploreStudio from "../components/workbenches/explore/ExploreStudio";
import LiveExplore from "../components/workbenches/explore/live/LiveExplore";
import { createMemoryExploreAdapter } from "../components/workbenches/explore/live/memoryAdapter";
import type { BenchProps } from "../components/workbenches/WorkbenchStudio";
import { isTourDemoMode, useTourState } from "../tour/tourStore";
import { getTourExploreAdapter } from "../tour/demoData";
import { liveBackend, currentAccountId } from "./research-live";
import { createLiveExploreAdapter } from "./explore-live";
import FieldPage from "../components/workbenches/explore/live/field/FieldPage";
import {
  applyDelegationToPlan,
  decideDelegation,
  delegateToSwarm,
  finishDelegation,
  generateDelegationBrief,
  listDelegations,
  researchHref,
  resumeDelegation,
  type ExploreSupplementDimension,
  type ExploreSwarmMode,
} from "./delegation-live";

/**
 * 探索台：
 * - 导览演示模式（isTourDemoMode）：挂载最新 LiveExplore + 大连冬季海岸线旅拍零网络内存回放适配器（绝不触发后端 /v1/approvals 或 SSE）；
 * - 真实模式（liveBackend）：接控制面（每份档案一个适配器）；
 * - 非导览 mock 模式：保留京都示例（?explore=memory 可看本地内存版）。
 */
export default function ExploreStudioData(props: BenchProps) {
  useTourState();
  const tourDemo = isTourDemoMode();
  const dossierId = props.dossier?.id;
  const memory = !tourDemo && !liveBackend && new URLSearchParams(window.location.search).get("explore") === "memory";

  const adapter = useMemo(
    () =>
      tourDemo
        ? getTourExploreAdapter(dossierId ?? "mock-exploration-0")
        : liveBackend && dossierId
          ? createLiveExploreAdapter(dossierId)
          : memory
            ? createMemoryExploreAdapter()
            : undefined,
    [tourDemo, dossierId, memory],
  );

  const onDelegate = useMemo(
    () =>
      !tourDemo && liveBackend && dossierId
        ? (
            question: string,
            background: string,
            opts?: {
              expected?: string;
              constraints?: string;
              exploreMode?: ExploreSwarmMode;
              stopIds?: string[];
              missingDimensions?: ExploreSupplementDimension[];
              weatherFallback?: boolean;
            },
          ) =>
            delegateToSwarm({
              fromBench: "exploration",
              fromDossierId: dossierId,
              question,
              background,
              exploreMode: opts?.exploreMode ?? "discovery",
              ...(opts?.expected ? { expected: opts.expected } : {}),
              ...(opts?.constraints ? { constraints: opts.constraints } : {}),
              ...(opts?.stopIds?.length ? { stopIds: opts.stopIds } : {}),
              ...(opts?.missingDimensions?.length ? { missingDimensions: opts.missingDimensions } : {}),
              ...(opts?.weatherFallback ? { weatherFallback: true } : {}),
            }).then(r => ({
              delegationId: r.delegationId,
              researchDossierId: r.researchDossierId,
              href: researchHref(r.researchDossierId),
            }))
        : undefined,
    [tourDemo, dossierId],
  );

  const delegationApi = useMemo(
    () =>
      !tourDemo && liveBackend && dossierId
        ? {
            list: () => listDelegations(dossierId),
            adopt: (id: string, resultVersion?: number) => decideDelegation(id, "adopt", resultVersion),
            finish: (id: string) => finishDelegation(id),
            resume: (id: string) => resumeDelegation(id),
            brief: (id: string, force?: boolean) => generateDelegationBrief(id, force),
            applyToPlan: (id: string, opts?: { replaceExisting?: boolean; forceBrief?: boolean }) =>
              applyDelegationToPlan(id, opts),
            href: researchHref,
          }
        : undefined,
    [tourDemo, dossierId],
  );

  if (!adapter) return <ExploreStudio {...props} />;
  const demoDossier =
    tourDemo && props.dossier ? { ...props.dossier, title: "大连冬季海岸线旅拍" } : props.dossier;
  // 手机：工作台三栏放不下，直接进全屏现场（09-explore-v2.md：手机 / iPad 各一套）
  if (!tourDemo && typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches && props.dossier)
    return <FieldPage adapter={adapter} title={props.dossier.title} dossierId={props.dossier.id} accountId={currentAccountId() ?? ""} />;

  return (
    <LiveExplore
      key={tourDemo ? `tour-${dossierId ?? "expl"}` : (dossierId ?? "memory")}
      {...props}
      dossier={demoDossier}
      adapter={adapter}
      onDelegate={onDelegate}
      delegationApi={delegationApi}
    />
  );
}

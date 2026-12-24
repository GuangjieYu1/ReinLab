import { useCallback, useMemo } from "react";
import ResearchStudio from "../components/workbenches/research/ResearchStudio";
import type { BenchProps } from "../components/workbenches/WorkbenchStudio";
import { isTourDemoMode, useTourState } from "../tour/tourStore";
import { getTourResearchBundle } from "../tour/demoData";
import { liveBackend } from "./research-live";
import { createLiveReadAdapter } from "./read-live";
import { createLiveSwarmAdapter } from "./swarm-live";
import { liveResearchCaseClient } from "./research-case-live";

/** 研究台数据注入层：
 * - 导览演示模式（isTourDemoMode）：挂载零网络内存版四面案卷工作台 + 10× 群研回放（绝不碰 liveBackend）；
 * - 真实模式（liveBackend）：接控制面四面研究案卷工作台（定稿/群研/证据库/自研）。
 */
export default function ResearchStudioData(props: BenchProps) {
  useTourState();
  const tourDemo = isTourDemoMode();
  const dossierId = props.dossier?.id;

  const tourBundle = useMemo(
    () => (tourDemo ? getTourResearchBundle(dossierId ?? "mock-research-0") : null),
    [tourDemo, dossierId],
  );
  const adapter = useMemo(
    () => (!tourDemo && liveBackend ? createLiveReadAdapter(dossierId) : undefined),
    [tourDemo, dossierId],
  );
  const swarmAdapter = useMemo(
    () => (!tourDemo && liveBackend ? createLiveSwarmAdapter(dossierId) : undefined),
    [tourDemo, dossierId],
  );
  const createSwarm = useCallback(
    (targetDossierId: string, selectedRunId?: string | null) =>
      createLiveSwarmAdapter(targetDossierId, undefined, selectedRunId),
    [],
  );

  if (tourDemo && tourBundle) {
    const demoDossier = props.dossier
      ? { ...props.dossier, title: "为「经济金融」构建大学级系统课程材料库" }
      : props.dossier;
    return (
      <ResearchStudio
        {...props}
        dossier={demoDossier}
        adapter={tourBundle.readAdapter}
        swarmAdapter={tourBundle.swarmAdapter}
        caseClient={tourBundle.caseClient}
        createSwarmAdapter={tourBundle.createSwarmAdapter}
      />
    );
  }

  if (!liveBackend) return <ResearchStudio {...props} />;
  return (
    <ResearchStudio
      {...props}
      adapter={adapter}
      swarmAdapter={swarmAdapter}
      caseClient={liveResearchCaseClient}
      createSwarmAdapter={createSwarm}
    />
  );
}

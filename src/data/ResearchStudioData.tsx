import { useCallback, useMemo } from "react";
import ResearchStudio from "../components/workbenches/research/ResearchStudio";
import type { BenchProps } from "../components/workbenches/WorkbenchStudio";
import { liveBackend } from "./research-live";
import { createLiveReadAdapter } from "./read-live";
import { createLiveSwarmAdapter } from "./swarm-live";
import { liveResearchCaseClient } from "./research-case-live";

/** 研究台数据注入层：live 模式下接四面研究案卷工作台（定稿/群研/证据库/自研），移除旧 READ 限制。 */
export default function ResearchStudioData(props: BenchProps) {
  const dossierId = props.dossier?.id;
  const adapter = useMemo(
    () => (liveBackend ? createLiveReadAdapter(dossierId) : undefined),
    [dossierId],
  );
  const swarmAdapter = useMemo(
    () => (liveBackend ? createLiveSwarmAdapter(dossierId) : undefined),
    [dossierId],
  );
  const createSwarm = useCallback(
    (targetDossierId: string, selectedRunId?: string | null) =>
      createLiveSwarmAdapter(targetDossierId, undefined, selectedRunId),
    [],
  );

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

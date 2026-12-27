import EngineeringBench from '../components/workbenches/engineering/EngineeringBench';
import LiveEngineering from '../components/workbenches/engineering/live/LiveEngineering';
import type { BenchProps } from '../components/workbenches/WorkbenchStudio';
import { liveBackend } from './research-live';

/**
 * 工程台 ENGR：真实模式接 ReinLab ENGR 引擎（01 地图 / 02 拍板 / 03 落地 / 04 验收 / 05 仓库 + 主控 DSH）；
 * 演示模式保留原有 EngineeringBench 静态示例。
 */
export default function EngineeringStudioData(props: BenchProps) {
  if (!liveBackend || !props.dossier?.id) return <EngineeringBench {...props} />;
  return <LiveEngineering key={props.dossier.id} {...props} />;
}

import { useMemo } from 'react';
import CourseStudio from '../components/workbenches/course/CourseStudio';
import LiveCurriculum from '../components/workbenches/course/live/LiveCurriculum';
import type { BenchProps } from '../components/workbenches/WorkbenchStudio';
import { liveBackend } from './research-live';
import { createLiveCurriculumAdapter } from './curriculum-live';

/**
 * 课程台 CURR：真实模式接控制面（每份档案一门课，48-curriculum-workbench.md）；
 * 演示模式保留原有 CourseStudio 静态示例。
 */
export default function CurriculumStudioData(props: BenchProps) {
  const dossierId = props.dossier?.id;
  const adapter = useMemo(
    () => (liveBackend && dossierId ? createLiveCurriculumAdapter(dossierId) : undefined),
    [dossierId],
  );
  if (!adapter) return <CourseStudio {...props} />;
  return <LiveCurriculum key={dossierId} {...props} adapter={adapter} />;
}

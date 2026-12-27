import { useMemo } from 'react';
import CourseStudio from '../components/workbenches/course/CourseStudio';
import LiveCurriculum from '../components/workbenches/course/live/LiveCurriculum';
import type { BenchProps } from '../components/workbenches/WorkbenchStudio';
import { isTourDemoMode, useTourState } from '../tour/tourStore';
import { getTourCurriculumAdapter } from '../tour/demoData';
import { liveBackend } from './research-live';
import { createLiveCurriculumAdapter } from './curriculum-live';

/**
 * 课程台 CURR：
 * - 导览演示模式（isTourDemoMode）：挂载最新 LiveCurriculum + 零网络内存回放适配器；
 * - 真实模式（liveBackend）：接控制面（每份档案一门课，48-curriculum-workbench.md）；
 * - 非导览 mock 模式：保留原有 CourseStudio 静态示例。
 */
export default function CurriculumStudioData(props: BenchProps) {
  useTourState();
  const tourDemo = isTourDemoMode();
  const dossierId = props.dossier?.id;
  const adapter = useMemo(
    () =>
      tourDemo
        ? getTourCurriculumAdapter(dossierId ?? 'mock-curriculum-0')
        : liveBackend && dossierId
          ? createLiveCurriculumAdapter(dossierId)
          : undefined,
    [tourDemo, dossierId],
  );
  if (!adapter) return <CourseStudio {...props} />;
  const demoDossier =
    tourDemo && props.dossier ? { ...props.dossier, title: '数理统计与概率论' } : props.dossier;
  return <LiveCurriculum key={tourDemo ? `tour-${dossierId ?? 'curr'}` : dossierId} {...props} dossier={demoDossier} adapter={adapter} />;
}

import { useMemo } from 'react';
import CreativeStudio from '../components/workbenches/creative/CreativeStudio';
import { LiveCreative } from '../components/workbenches/creative/live/LiveWorld';
import type { BenchProps } from '../components/workbenches/WorkbenchStudio';
import { isTourDemoMode, useTourState } from '../tour/tourStore';
import { getTourCreativeAdapter } from '../tour/demoData';
import { liveBackend } from './research-live';
import { createLiveCreativeAdapter } from './creative-live';

/**
 * 创作台：
 * - 导览演示模式（isTourDemoMode）：挂载最新 LiveCreative（国家海洋博物馆宣传片）+ 零网络内存回放适配器；
 * - 真实模式（liveBackend）：接控制面（每份档案一个世界观，20-creative-contract.md）；
 * - 非导览 mock 模式：保留原有魔戒示例。
 */
export default function CreativeStudioData(props: BenchProps) {
  useTourState();
  const tourDemo = isTourDemoMode();
  const dossierId = props.dossier?.id;
  const adapter = useMemo(
    () =>
      tourDemo
        ? getTourCreativeAdapter(dossierId ?? 'mock-creative-0')
        : liveBackend && dossierId
          ? createLiveCreativeAdapter(dossierId)
          : undefined,
    [tourDemo, dossierId],
  );
  if (!adapter) return <CreativeStudio {...props} />;
  const demoDossier =
    tourDemo && props.dossier ? { ...props.dossier, title: '国家海洋博物馆宣传片' } : props.dossier;
  // 48：统一外壳（左活画布 + 右常驻解语花）；按档案重挂，外壳自己记住当前面
  return <LiveCreative key={tourDemo ? `tour-${dossierId ?? 'crtv'}` : dossierId} {...props} dossier={demoDossier} adapter={adapter} />;
}

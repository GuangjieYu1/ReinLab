import React, { Component, type ComponentType, type ErrorInfo, type ReactNode } from 'react';
import type { AutomationCockpit } from '../../../../../data/automation-live';
import PolarRadar from './centerpieces/PolarRadar';
import ForceConstellation from './centerpieces/ForceConstellation';
import TelemetryScope from './centerpieces/TelemetryScope';
import SparkBandSeries from './dock/SparkBandSeries';
import RankedDeviationBar from './dock/RankedDeviationBar';
import DistributionHistoHeat from './dock/DistributionHistoHeat';
import EventLogWaterfall from './dock/EventLogWaterfall';

export interface CenterpieceRenderProps<TData = unknown> {
  data: TData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
  reduced?: boolean;
}

export interface DockRenderProps<TData = unknown> {
  data: TData;
  theme: AutomationCockpit.CockpitTheme;
  selectedEntityKey: string | null;
  onSelectEntity?: (entityKey: string) => void;
}

export const CENTERPIECE_REGISTRY: {
  POLAR_RADAR: ComponentType<CenterpieceRenderProps<AutomationCockpit.PolarRadarData>>;
  FORCE_CONSTELLATION: ComponentType<CenterpieceRenderProps<AutomationCockpit.ForceConstellationData>>;
  MULTI_AXIS_TELEMETRY_SCOPE: ComponentType<CenterpieceRenderProps<AutomationCockpit.TelemetryScopeData>>;
} = {
  POLAR_RADAR: PolarRadar,
  FORCE_CONSTELLATION: ForceConstellation,
  MULTI_AXIS_TELEMETRY_SCOPE: TelemetryScope,
};

export const DOCK_REGISTRY: {
  SPARK_BAND_SERIES: ComponentType<DockRenderProps<AutomationCockpit.SparkBandData>>;
  RANKED_DEVIATION_BAR: ComponentType<DockRenderProps<AutomationCockpit.RankedDeviationData>>;
  DISTRIBUTION_HISTO_HEAT: ComponentType<DockRenderProps<AutomationCockpit.DistHeatData>>;
  EVENT_LOG_WATERFALL: ComponentType<DockRenderProps<AutomationCockpit.EventWaterfallData>>;
} = {
  SPARK_BAND_SERIES: SparkBandSeries,
  RANKED_DEVIATION_BAR: RankedDeviationBar,
  DISTRIBUTION_HISTO_HEAT: DistributionHistoHeat,
  EVENT_LOG_WATERFALL: EventLogWaterfall,
};

interface SlotErrorBoundaryProps {
  slotLabel: string;
  resetKey: string;
  fallback?: ReactNode;
  children?: ReactNode;
}

interface SlotErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class SlotErrorBoundary extends Component<SlotErrorBoundaryProps, SlotErrorBoundaryState> {
  state: SlotErrorBoundaryState = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): SlotErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Prefab render fault',
    };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Isolated per-slot error boundary: prevents a single prefab failure from taking down the cockpit stage.
  }

  componentDidUpdate(prevProps: SlotErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '' });
    }
  }

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    if (this.props.fallback) return this.props.fallback;
    return React.createElement(
      'div',
      { className: 'cp-slot-error', role: 'alert' },
      React.createElement('strong', null, `${this.props.slotLabel} · FALLBACK`),
      React.createElement('small', null, this.state.errorMessage.slice(0, 120)),
    );
  }
}

function buildFallbackTelemetryData(label: string): AutomationCockpit.TelemetryScopeData {
  return {
    axes: [
      { label: 'INGEST', valueNorm: 0.72, rawLabel: 'NOMINAL', breach: false },
      { label: 'COMPUTE', valueNorm: 0.68, rawLabel: 'NOMINAL', breach: false },
      { label: 'ALERT', valueNorm: 0.54, rawLabel: 'READY', breach: false },
    ],
    healthScore: 88,
    statusLabel: 'DEGRADED',
    headlineMetric: `${label} · SAFE FALLBACK`,
  };
}

export function renderCenterpiecePrefab(
  payload: AutomationCockpit.CenterpiecePayload,
  theme: AutomationCockpit.CockpitTheme,
  selectedEntityKey: string | null,
  onSelectEntity?: (entityKey: string) => void,
  reduced?: boolean,
): ReactNode {
  const fallback = React.createElement(TelemetryScope, {
    data: buildFallbackTelemetryData(payload.kind),
    theme,
    selectedEntityKey,
    onSelectEntity,
    reduced,
  });

  let element: ReactNode;
  switch (payload.kind) {
    case 'POLAR_RADAR':
      element = React.createElement(CENTERPIECE_REGISTRY.POLAR_RADAR, {
        data: payload.data,
        theme,
        selectedEntityKey,
        onSelectEntity,
        reduced,
      });
      break;
    case 'FORCE_CONSTELLATION':
      element = React.createElement(CENTERPIECE_REGISTRY.FORCE_CONSTELLATION, {
        data: payload.data,
        theme,
        selectedEntityKey,
        onSelectEntity,
        reduced,
      });
      break;
    case 'MULTI_AXIS_TELEMETRY_SCOPE':
      element = React.createElement(CENTERPIECE_REGISTRY.MULTI_AXIS_TELEMETRY_SCOPE, {
        data: payload.data,
        theme,
        selectedEntityKey,
        onSelectEntity,
        reduced,
      });
      break;
    default:
      element = fallback;
  }

  return React.createElement(
    SlotErrorBoundary,
    {
      slotLabel: `CENTERPIECE:${payload.kind}`,
      resetKey: `${payload.kind}:${theme.archetype}`,
      fallback,
    },
    element,
  );
}

export function renderDockPrefab(
  slot: AutomationCockpit.DockSlotPayload,
  theme: AutomationCockpit.CockpitTheme,
  selectedEntityKey: string | null,
  onSelectEntity?: (entityKey: string) => void,
): ReactNode {
  let element: ReactNode;
  switch (slot.kind) {
    case 'SPARK_BAND_SERIES':
      element = React.createElement(DOCK_REGISTRY.SPARK_BAND_SERIES, {
        data: slot.data,
        theme,
        selectedEntityKey,
        onSelectEntity,
      });
      break;
    case 'RANKED_DEVIATION_BAR':
      element = React.createElement(DOCK_REGISTRY.RANKED_DEVIATION_BAR, {
        data: slot.data,
        theme,
        selectedEntityKey,
        onSelectEntity,
      });
      break;
    case 'DISTRIBUTION_HISTO_HEAT':
      element = React.createElement(DOCK_REGISTRY.DISTRIBUTION_HISTO_HEAT, {
        data: slot.data,
        theme,
        selectedEntityKey,
        onSelectEntity,
      });
      break;
    case 'EVENT_LOG_WATERFALL':
      element = React.createElement(DOCK_REGISTRY.EVENT_LOG_WATERFALL, {
        data: slot.data,
        theme,
        selectedEntityKey,
        onSelectEntity,
      });
      break;
    default:
      element = React.createElement('div', { className: 'cp-dock-empty' }, 'Unsupported widget');
  }

  return React.createElement(
    SlotErrorBoundary,
    {
      slotLabel: slot.title || slot.slotId,
      resetKey: `${slot.slotId}:${slot.kind}:${theme.archetype}`,
    },
    element,
  );
}

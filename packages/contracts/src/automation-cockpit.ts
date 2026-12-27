// ReinLab AUTO Phase 1 · Operations Cockpit Factory shared wire contracts (schemaVersion=1).
// Strict Zod v3 schemas + derived TS types shared between backend compiler/projector and frontend runtime.
import { z } from 'zod'
import { Automation } from './automation'

export namespace AutomationCockpit {
  export const SchemaVersion = z.literal(1)
  export type SchemaVersion = z.infer<typeof SchemaVersion>

  export const DomainHint = z.enum([
    'airspace_geo',
    'social_sentiment',
    'risk_timeseries',
    'system_topology',
    'generic',
  ])
  export type DomainHint = z.infer<typeof DomainHint>

  export const SemanticRole = z.enum([
    'entity_id',
    'event_time',
    'geo_lat',
    'geo_lon',
    'altitude',
    'heading',
    'velocity',
    'polarity',
    'topic_tag',
    'source_platform',
    'metric',
    'baseline',
    'deviation',
    'anomaly_score',
    'status_enum',
    'raw_evidence',
  ])
  export type SemanticRole = z.infer<typeof SemanticRole>

  export const ColumnDtype = z.enum(['float', 'int', 'text', 'bool', 'timestamp', 'unknown'])
  export type ColumnDtype = z.infer<typeof ColumnDtype>

  export const StatusLevel = z.enum(['ok', 'warn', 'critical'])
  export type StatusLevel = z.infer<typeof StatusLevel>

  export const NodeHealth = z.enum(['idle', 'running', 'ok', 'warning', 'critical', 'unknown'])
  export type NodeHealth = z.infer<typeof NodeHealth>

  export const ThemeArchetype = z.enum(['atc', 'editorial', 'rhine', 'wandering'])
  export type ThemeArchetype = z.infer<typeof ThemeArchetype>

  export const ThemePolarity = z.enum(['dark', 'light'])
  export type ThemePolarity = z.infer<typeof ThemePolarity>

  export const ThemeDensity = z.enum(['war_room', 'balanced', 'editorial_calm'])
  export type ThemeDensity = z.infer<typeof ThemeDensity>

  export const ThemeMotion = z.enum(['relay_step', 'hydro_glide', 'crisp_spring'])
  export type ThemeMotion = z.infer<typeof ThemeMotion>

  export const AttentionTier = z.enum(['hero', 'flow', 'reference', 'critical'])
  export type AttentionTier = z.infer<typeof AttentionTier>

  export const CenterpieceKind = z.enum([
    'POLAR_RADAR',
    'FORCE_CONSTELLATION',
    'MULTI_AXIS_TELEMETRY_SCOPE',
  ])
  export type CenterpieceKind = z.infer<typeof CenterpieceKind>

  export const DockWidgetKind = z.enum([
    'SPARK_BAND_SERIES',
    'RANKED_DEVIATION_BAR',
    'DISTRIBUTION_HISTO_HEAT',
    'EVENT_LOG_WATERFALL',
  ])
  export type DockWidgetKind = z.infer<typeof DockWidgetKind>

  // ── 1. DryRunProfile ────────────────────────────────────────────────────
  export const TopValueEntry = z
    .object({
      value: z.string(),
      count: z.number().int().min(0),
    })
    .strict()
  export type TopValueEntry = z.infer<typeof TopValueEntry>

  export const ColumnStats = z
    .object({
      min: z.number().finite().nullable(),
      max: z.number().finite().nullable(),
      p50: z.number().finite().nullable(),
      p95: z.number().finite().nullable(),
      nullRatio: z.number().min(0).max(1),
      distinctCount: z.number().int().min(0),
      topValues: z.array(TopValueEntry).max(16),
    })
    .strict()
  export type ColumnStats = z.infer<typeof ColumnStats>

  export const ColumnProfile = z
    .object({
      fieldId: z.string().min(1).max(128),
      dtype: ColumnDtype,
      unit: z.string().min(1).max(64).optional(),
      semanticRole: SemanticRole,
      stats: ColumnStats,
    })
    .strict()
  export type ColumnProfile = z.infer<typeof ColumnProfile>

  export const NodeProfile = z
    .object({
      nodeId: z.string().min(1).max(128),
      kind: z.enum([
        'source_table',
        'source_http',
        'source_sys_events',
        'filter',
        'derive',
        'lookup_baseline',
        'window_agg',
        'group_agg',
        'rule_eval',
        'alert_sink',
        'python_sandbox',
      ]),
      title: z.string().min(1).max(200),
      columns: z.array(ColumnProfile),
      inRows: z.number().int().min(0),
      outRows: z.number().int().min(0),
      rejectedRows: z.number().int().min(0),
      hasBranch: z.boolean(),
      hasSideTap: z.boolean(),
      hasAlertRule: z.boolean(),
    })
    .strict()
  export type NodeProfile = z.infer<typeof NodeProfile>

  export const DryRunProfile = z
    .object({
      flowDigest: z.string().min(1).max(128),
      sampledAt: z.string().datetime({ offset: true }),
      entityKeyField: z.string().min(1).max(128).nullable(),
      detectedDomainHint: DomainHint,
      nodes: z.record(NodeProfile),
    })
    .strict()
  export type DryRunProfile = z.infer<typeof DryRunProfile>

  // ── 2. BindingExpr ──────────────────────────────────────────────────────
  export const EntityColBinding = z
    .object({
      kind: z.literal('entity_col'),
      nodeId: z.string().min(1).max(128),
      field: z.string().min(1).max(128),
      format: z.string().min(1).max(64).optional(),
    })
    .strict()
  export type EntityColBinding = z.infer<typeof EntityColBinding>

  export const NodeMetricBinding = z
    .object({
      kind: z.literal('node_metric'),
      nodeId: z.string().min(1).max(128),
      metric: z.enum(['in_rows', 'out_rows', 'drop_rate', 'breach_count', 'p95']),
      field: z.string().min(1).max(128).optional(),
    })
    .strict()
  export type NodeMetricBinding = z.infer<typeof NodeMetricBinding>

  export const SeriesColBinding = z
    .object({
      kind: z.literal('series_col'),
      nodeId: z.string().min(1).max(128),
      xField: z.string().min(1).max(128),
      yField: z.string().min(1).max(128),
      baselineField: z.string().min(1).max(128).optional(),
      groupBy: z.string().min(1).max(128).optional(),
    })
    .strict()
  export type SeriesColBinding = z.infer<typeof SeriesColBinding>

  export const EdgePayloadBinding = z
    .object({
      kind: z.literal('edge_payload'),
      edgeId: z.string().min(1).max(128),
      field: z.string().min(1).max(128),
      label: z.string().min(1).max(64).optional(),
    })
    .strict()
  export type EdgePayloadBinding = z.infer<typeof EdgePayloadBinding>

  export const BindingExpr = z.discriminatedUnion('kind', [
    EntityColBinding,
    NodeMetricBinding,
    SeriesColBinding,
    EdgePayloadBinding,
  ])
  export type BindingExpr = z.infer<typeof BindingExpr>

  // ── 3. CockpitBlueprint ─────────────────────────────────────────────────
  export const ResolvedPalette = z
    .object({
      bgCanvas: z.string().min(4).max(32),
      bgSurface: z.string().min(4).max(32),
      bgElevated: z.string().min(4).max(32),
      bgOverlay: z.string().min(4).max(48),
      borderSubtle: z.string().min(4).max(48),
      borderStrong: z.string().min(4).max(48),
      textPrimary: z.string().min(4).max(32),
      textSecondary: z.string().min(4).max(32),
      textMuted: z.string().min(4).max(32),
      accentPrimary: z.string().min(4).max(32),
      accentSecondary: z.string().min(4).max(32),
      accentOnPrimary: z.string().min(4).max(32),
      statusOk: z.string().min(4).max(32),
      statusWarn: z.string().min(4).max(32),
      statusCritical: z.string().min(4).max(32),
      statusInfo: z.string().min(4).max(32),
      gridLine: z.string().min(4).max(48),
      xrayGlow: z.string().min(4).max(48),
      contrastRatioPrimary: z.number().min(4.5),
      contrastRatioSecondary: z.number().min(4.5),
    })
    .strict()
  export type ResolvedPalette = z.infer<typeof ResolvedPalette>

  export const CockpitTheme = z
    .object({
      archetype: ThemeArchetype,
      polarity: ThemePolarity,
      accentMood: z.string().min(1).max(64).optional(),
      density: ThemeDensity,
      motion: ThemeMotion,
      resolvedPalette: ResolvedPalette,
    })
    .strict()
  export type CockpitTheme = z.infer<typeof CockpitTheme>

  export const EntityTableColumn = z
    .object({
      id: z.string().min(1).max(64),
      label: z.string().min(1).max(80),
      binding: BindingExpr,
      align: z.enum(['left', 'right', 'center']).optional(),
      widthPx: z.number().int().min(40).max(480).optional(),
    })
    .strict()
  export type EntityTableColumn = z.infer<typeof EntityTableColumn>

  export const EntityTableSpec = z
    .object({
      title: z.string().min(1).max(120),
      entityKeyBinding: BindingExpr,
      labelField: z.string().min(1).max(128),
      columns: z.array(EntityTableColumn).min(1).max(12),
      severityBinding: BindingExpr,
      defaultSort: z
        .object({
          columnId: z.string().min(1).max(64),
          direction: z.enum(['asc', 'desc']),
        })
        .strict(),
    })
    .strict()
  export type EntityTableSpec = z.infer<typeof EntityTableSpec>

  export const NodeBindingSpec = z
    .object({
      attention: AttentionTier,
      heroMetric: BindingExpr,
      xrayBinding: BindingExpr,
      capsuleBinding: BindingExpr.optional(),
    })
    .strict()
  export type NodeBindingSpec = z.infer<typeof NodeBindingSpec>

  export const CenterpieceSpec = z
    .object({
      kind: CenterpieceKind,
      aspectRatio: z.enum(['square', 'wide']),
      title: z.string().min(1).max(120),
      subtitle: z.string().min(1).max(200).optional(),
      bindings: z.record(BindingExpr),
    })
    .strict()
  export type CenterpieceSpec = z.infer<typeof CenterpieceSpec>

  export const DockSlotSpec = z
    .object({
      slotId: z.string().min(1).max(64),
      kind: DockWidgetKind,
      title: z.string().min(1).max(120),
      subtitle: z.string().min(1).max(200).optional(),
      bindings: z.record(BindingExpr),
    })
    .strict()
  export type DockSlotSpec = z.infer<typeof DockSlotSpec>

  export const EmergencyThreshold = z
    .object({
      nodeId: z.string().min(1).max(128),
      field: z.string().min(1).max(128),
      op: z.enum(['gt', 'lt']),
      value: z.number().finite(),
      headline: z.string().min(1).max(200),
    })
    .strict()
  export type EmergencyThreshold = z.infer<typeof EmergencyThreshold>

  export const AlertRoutingSpec = z
    .object({
      streamRuleNodeIds: z.array(z.string().min(1).max(128)),
      emergencyThreshold: EmergencyThreshold.optional(),
    })
    .strict()
  export type AlertRoutingSpec = z.infer<typeof AlertRoutingSpec>

  export const BlueprintSubsystem = z
    .object({
      id: z.string().min(1).max(128),
      code: z.string().min(1).max(16),
      title: z.string().min(1).max(120),
      description: z.string().max(300).optional(),
      order: z.number().int().min(1).max(32),
      nodeIds: z.array(z.string().min(1).max(128)).min(1),
      tapIds: z.array(z.string().min(1).max(128)).optional(),
    })
    .strict()
  export type BlueprintSubsystem = z.infer<typeof BlueprintSubsystem>

  export const CockpitBlueprint = z
    .object({
      schemaVersion: SchemaVersion,
      blueprintId: z.string().min(1).max(128),
      flowDigest: z.string().min(1).max(128),
      title: z.string().min(1).max(200),
      subtitle: z.string().min(1).max(300),
      theme: CockpitTheme,
      entityTable: EntityTableSpec,
      nodeBindings: z.record(NodeBindingSpec),
      centerpiece: CenterpieceSpec,
      dockSlots: z.tuple([DockSlotSpec, DockSlotSpec, DockSlotSpec, DockSlotSpec]),
      alertRouting: AlertRoutingSpec,
      subsystems: z.array(BlueprintSubsystem).optional(),
    })
    .strict()
  export type CockpitBlueprint = z.infer<typeof CockpitBlueprint>

  // ── 4. PrefabDataContract payloads ──────────────────────────────────────
  export const PolarRadarTarget = z
    .object({
      id: z.string().min(1),
      label: z.string().min(1),
      sublabel: z.string().optional(),
      angleDeg: z.number().finite(),
      radiusNorm: z.number().min(0).max(1),
      altLabel: z.string().optional(),
      velocityLabel: z.string().optional(),
      headingDeg: z.number().finite().optional(),
      status: StatusLevel,
    })
    .strict()
  export type PolarRadarTarget = z.infer<typeof PolarRadarTarget>

  export const PolarRadarData = z
    .object({
      targets: z.array(PolarRadarTarget),
      rangeRings: z.array(z.string()),
      lockedId: z.string().nullable(),
      sweepRpm: z.number().finite().min(0),
      headlineMetric: z.string(),
      subtitle: z.string().optional(),
      focusedEntityId: z.string().nullable().optional(),
    })
    .strict()
  export type PolarRadarData = z.infer<typeof PolarRadarData>

  export const ForceConstellationSatellite = z
    .object({
      id: z.string().min(1),
      label: z.string().min(1),
      platform: z.string(),
      weight: z.number().finite().min(0),
      polarity: z.number().finite().min(-1).max(1),
      linkStrength: z.number().finite().min(0).max(1),
      status: StatusLevel,
      sublabel: z.string().optional(),
    })
    .strict()
  export type ForceConstellationSatellite = z.infer<typeof ForceConstellationSatellite>

  export const ForceConstellationData = z
    .object({
      centerNode: z
        .object({
          id: z.string().min(1),
          label: z.string().min(1),
          scoreLabel: z.string(),
          polarity: z.number().finite().min(-1).max(1),
        })
        .strict(),
      satellites: z.array(ForceConstellationSatellite),
      shockwaveIntensity: z.number().finite().min(0).max(1),
      focusedEntityId: z.string().nullable().optional(),
    })
    .strict()
  export type ForceConstellationData = z.infer<typeof ForceConstellationData>

  export const TelemetryScopeAxis = z
    .object({
      label: z.string().min(1),
      valueNorm: z.number().finite().min(0).max(1),
      rawLabel: z.string(),
      breach: z.boolean(),
      entityKey: z.string().optional(),
    })
    .strict()
  export type TelemetryScopeAxis = z.infer<typeof TelemetryScopeAxis>

  export const TelemetryScopeData = z
    .object({
      axes: z.array(TelemetryScopeAxis),
      healthScore: z.number().finite().min(0).max(100),
      statusLabel: z.string(),
      headlineMetric: z.string(),
      focusedEntityId: z.string().nullable().optional(),
    })
    .strict()
  export type TelemetryScopeData = z.infer<typeof TelemetryScopeData>

  export const SparkBandPoint = z
    .object({
      ts: z.string(),
      label: z.string(),
      value: z.number().finite(),
      baseline: z.number().finite().nullable().optional(),
      upper: z.number().finite().nullable().optional(),
      lower: z.number().finite().nullable().optional(),
      entityKey: z.string().optional(),
    })
    .strict()
  export type SparkBandPoint = z.infer<typeof SparkBandPoint>

  export const SparkBandData = z
    .object({
      unit: z.string().optional(),
      currentLabel: z.string(),
      deltaLabel: z.string().optional(),
      series: z.array(SparkBandPoint),
      breachThreshold: z.number().finite().nullable().optional(),
      focusedEntityId: z.string().nullable().optional(),
    })
    .strict()
  export type SparkBandData = z.infer<typeof SparkBandData>

  export const RankedDeviationItem = z
    .object({
      id: z.string().min(1),
      entityKey: z.string().min(1),
      label: z.string().min(1),
      sublabel: z.string().optional(),
      value: z.number().finite(),
      baseline: z.number().finite().nullable(),
      deviation: z.number().finite(),
      formattedValue: z.string(),
      status: StatusLevel,
    })
    .strict()
  export type RankedDeviationItem = z.infer<typeof RankedDeviationItem>

  export const RankedDeviationData = z
    .object({
      unit: z.string().optional(),
      maxAbsDeviation: z.number().finite().min(0),
      items: z.array(RankedDeviationItem),
      focusedEntityId: z.string().nullable().optional(),
    })
    .strict()
  export type RankedDeviationData = z.infer<typeof RankedDeviationData>

  export const DistHeatBin = z
    .object({
      label: z.string(),
      min: z.number().finite(),
      max: z.number().finite(),
      count: z.number().int().min(0),
      ratio: z.number().finite().min(0).max(1),
      highlighted: z.boolean().optional(),
    })
    .strict()
  export type DistHeatBin = z.infer<typeof DistHeatBin>

  export const DistHeatData = z
    .object({
      fieldLabel: z.string(),
      unit: z.string().optional(),
      p50Label: z.string(),
      p95Label: z.string(),
      bins: z.array(DistHeatBin),
      focusedBinIndex: z.number().int().min(0).nullable().optional(),
      focusedEntityId: z.string().nullable().optional(),
    })
    .strict()
  export type DistHeatData = z.infer<typeof DistHeatData>

  export const EventWaterfallItem = z
    .object({
      id: z.string().min(1),
      ts: z.string(),
      nodeId: z.string(),
      entityKey: z.string().optional(),
      title: z.string(),
      detail: z.string(),
      metricLabel: z.string().optional(),
      status: StatusLevel,
    })
    .strict()
  export type EventWaterfallItem = z.infer<typeof EventWaterfallItem>

  export const EventWaterfallData = z
    .object({
      items: z.array(EventWaterfallItem),
      totalCount: z.number().int().min(0),
      focusedEntityId: z.string().nullable().optional(),
    })
    .strict()
  export type EventWaterfallData = z.infer<typeof EventWaterfallData>

  export const CenterpiecePayload = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('POLAR_RADAR'), data: PolarRadarData }).strict(),
    z.object({ kind: z.literal('FORCE_CONSTELLATION'), data: ForceConstellationData }).strict(),
    z.object({ kind: z.literal('MULTI_AXIS_TELEMETRY_SCOPE'), data: TelemetryScopeData }).strict(),
  ])
  export type CenterpiecePayload = z.infer<typeof CenterpiecePayload>

  export const DockSlotPayload = z.discriminatedUnion('kind', [
    z
      .object({
        slotId: z.string().min(1),
        kind: z.literal('SPARK_BAND_SERIES'),
        title: z.string(),
        subtitle: z.string().optional(),
        data: SparkBandData,
      })
      .strict(),
    z
      .object({
        slotId: z.string().min(1),
        kind: z.literal('RANKED_DEVIATION_BAR'),
        title: z.string(),
        subtitle: z.string().optional(),
        data: RankedDeviationData,
      })
      .strict(),
    z
      .object({
        slotId: z.string().min(1),
        kind: z.literal('DISTRIBUTION_HISTO_HEAT'),
        title: z.string(),
        subtitle: z.string().optional(),
        data: DistHeatData,
      })
      .strict(),
    z
      .object({
        slotId: z.string().min(1),
        kind: z.literal('EVENT_LOG_WATERFALL'),
        title: z.string(),
        subtitle: z.string().optional(),
        data: EventWaterfallData,
      })
      .strict(),
  ])
  export type DockSlotPayload = z.infer<typeof DockSlotPayload>

  // ── 5. CockpitFrame ─────────────────────────────────────────────────────
  export const CockpitEntityRow = z
    .object({
      entityKey: z.string().min(1),
      label: z.string().min(1),
      sublabel: z.string().optional(),
      status: StatusLevel,
      score: z.number().finite().nullable(),
      cells: z.record(z.union([z.string(), z.number().finite(), z.null()])),
    })
    .strict()
  export type CockpitEntityRow = z.infer<typeof CockpitEntityRow>

  export const NodeEntityValue = z
    .object({
      display: z.string(),
      raw: z.union([z.string(), z.number().finite(), z.null()]),
      status: StatusLevel,
      progress: z.number().finite().min(0).max(1).optional(),
    })
    .strict()
  export type NodeEntityValue = z.infer<typeof NodeEntityValue>

  export const NodeInternals = z
    .object({
      kind: z.string(),
      summary: z.string(),
      exprPreview: z.string(),
      sampleKv: z.array(z.object({ k: z.string(), v: z.string() }).strict()),
    })
    .strict()
  export type NodeInternals = z.infer<typeof NodeInternals>

  export const NodeFrame = z
    .object({
      nodeId: z.string().min(1),
      health: NodeHealth,
      heroValue: z.string(),
      heroSub: z.string().optional(),
      inRows: z.number().int().min(0),
      outRows: z.number().int().min(0),
      sparkline: z.array(z.number().finite()),
      entityValues: z.record(NodeEntityValue),
      internals: NodeInternals,
    })
    .strict()
  export type NodeFrame = z.infer<typeof NodeFrame>

  export const EdgeCapsule = z
    .object({
      entityKey: z.string().min(1),
      text: z.string(),
      severity: StatusLevel,
    })
    .strict()
  export type EdgeCapsule = z.infer<typeof EdgeCapsule>

  export const EdgePayloadFrame = z
    .object({
      edgeId: z.string().min(1),
      flowRate: z.number().finite().min(0),
      severity: StatusLevel,
      capsules: z.array(EdgeCapsule),
    })
    .strict()
  export type EdgePayloadFrame = z.infer<typeof EdgePayloadFrame>

  export const TickerSeverity = z.enum(['ok', 'info', 'warn', 'critical'])
  export type TickerSeverity = z.infer<typeof TickerSeverity>

  export const TickerItem = z
    .object({
      id: z.string().min(1),
      tag: z.string().min(1).max(40),
      text: z.string().min(1).max(240),
      severity: TickerSeverity,
      entityKey: z.string().min(1).optional(),
    })
    .strict()
  export type TickerItem = z.infer<typeof TickerItem>

  export const DiagnosticChartKind = z.enum(['spectrum', 'trend', 'waterfall'])
  export type DiagnosticChartKind = z.infer<typeof DiagnosticChartKind>

  export const DiagnosticFormulaStep = z
    .object({
      label: z.string().min(1).max(80),
      tone: z.enum(['neutral', 'accent', 'warn', 'critical']).optional(),
    })
    .strict()
  export type DiagnosticFormulaStep = z.infer<typeof DiagnosticFormulaStep>

  export const DiagnosticWaterfallBar = z
    .object({
      label: z.string().min(1).max(48),
      value: z.number().finite(),
      tone: z.enum(['ok', 'warn', 'critical', 'neutral']),
    })
    .strict()
  export type DiagnosticWaterfallBar = z.infer<typeof DiagnosticWaterfallBar>

  export const StreamDiagnosticItem = z
    .object({
      id: z.string().min(1),
      ts: z.string(),
      nodeId: z.string(),
      entityKey: z.string().optional(),
      severity: z.enum(['info', 'warn']),
      title: z.string(),
      detail: z.string(),
      miniSeries: z.array(z.number().finite()).optional(),
      chartKind: DiagnosticChartKind.optional(),
      stepTag: z.string().min(1).max(64).optional(),
      formulaSteps: z.array(DiagnosticFormulaStep).max(8).optional(),
      thresholdNorm: z.number().finite().min(0).max(1).optional(),
      baselineSeries: z.array(z.number().finite()).optional(),
      waterfallBars: z.array(DiagnosticWaterfallBar).max(6).optional(),
    })
    .strict()
  export type StreamDiagnosticItem = z.infer<typeof StreamDiagnosticItem>

  export const EmergencyAlert = z
    .object({
      id: z.string().min(1),
      ts: z.string(),
      nodeId: z.string(),
      entityKey: z.string(),
      headline: z.string(),
      detail: z.string(),
      metricLabel: z.string(),
      actionHint: z.string(),
    })
    .strict()
  export type EmergencyAlert = z.infer<typeof EmergencyAlert>

  export const StreamStatus = z.enum(['snapshot', 'live_stream', 'replay'])
  export type StreamStatus = z.infer<typeof StreamStatus>

  export const CockpitFrame = z
    .object({
      flowDigest: z.string().min(1).max(128),
      runId: z.string().min(1).max(128),
      asOf: z.string().datetime({ offset: true }),
      clockMode: z.enum(['live', 'replay']),
      tickSeq: z.number().int().min(1).optional(),
      streamStatus: StreamStatus.optional(),
      entities: z.array(CockpitEntityRow),
      nodeFrames: z.record(NodeFrame),
      edgePayloads: z.record(EdgePayloadFrame),
      centerpieceData: CenterpiecePayload,
      dockData: z.tuple([DockSlotPayload, DockSlotPayload, DockSlotPayload, DockSlotPayload]),
      streamDiagnostics: z.array(StreamDiagnosticItem),
      popupAlerts: z.array(StreamDiagnosticItem).optional(),
      emergencyAlert: EmergencyAlert.nullable(),
      tickerBadge: z.string().min(1).max(48).optional(),
      tickerItems: z.array(TickerItem).optional(),
    })
    .strict()
  export type CockpitFrame = z.infer<typeof CockpitFrame>

  // ── 6. SerpentineLayoutResult ───────────────────────────────────────────
  export const LayoutPoint = z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
    })
    .strict()
  export type LayoutPoint = z.infer<typeof LayoutPoint>

  export const LayoutNodeBox = z
    .object({
      nodeId: z.string().min(1),
      row: z.number().int().min(0),
      col: z.number().int().min(0),
      direction: z.enum(['ltr', 'rtl']),
      x: z.number().finite(),
      y: z.number().finite(),
      width: z.number().finite().positive(),
      height: z.number().finite().positive(),
      tier: AttentionTier,
      lane: z.enum(['main', 'branch', 'side']),
    })
    .strict()
  export type LayoutNodeBox = z.infer<typeof LayoutNodeBox>

  export const LayoutEdgeRoute = z
    .object({
      edgeId: z.string().min(1),
      from: z.string().min(1),
      to: z.string().min(1),
      port: z.enum(['out', 'rejected']),
      pathD: z.string().min(1),
      waypoints: z.array(LayoutPoint),
      labelPoint: LayoutPoint,
      isUTurn: z.boolean(),
      isBackEdge: z.boolean().optional(),
    })
    .strict()
  export type LayoutEdgeRoute = z.infer<typeof LayoutEdgeRoute>

  export const LayoutRowBand = z
    .object({
      row: z.number().int().min(0),
      direction: z.enum(['ltr', 'rtl']),
      y: z.number().finite(),
      height: z.number().finite().positive(),
      nodeIds: z.array(z.string().min(1)),
    })
    .strict()
  export type LayoutRowBand = z.infer<typeof LayoutRowBand>

  export const SerpentineLayoutResult = z
    .object({
      width: z.number().finite().min(0),
      height: z.number().finite().min(0),
      columnsPerRow: z.number().int().min(1),
      rows: z.array(LayoutRowBand),
      nodes: z.record(LayoutNodeBox),
      edges: z.record(LayoutEdgeRoute),
      orderedNodeIds: z.array(z.string()),
      bounds: z
        .object({
          minX: z.number().finite(),
          minY: z.number().finite(),
          maxX: z.number().finite(),
          maxY: z.number().finite(),
        })
        .strict(),
    })
    .strict()
  export type SerpentineLayoutResult = z.infer<typeof SerpentineLayoutResult>

  // ── 7. Cockpit HTTP API request / response contracts ────────────────────
  export const CompileCockpitRequest = z
    .object({
      preferTheme: ThemeArchetype.optional(),
      polarity: ThemePolarity.optional(),
      accentMood: z.string().min(1).max(64).optional(),
      density: ThemeDensity.optional(),
      motion: ThemeMotion.optional(),
      forceRecompile: z.boolean().optional(),
    })
    .strict()
  export type CompileCockpitRequest = z.infer<typeof CompileCockpitRequest>

  export const PatchDockSlot = z
    .object({
      slotId: z.string().min(1).max(64),
      kind: DockWidgetKind,
      title: z.string().min(1).max(120).optional(),
      subtitle: z.string().min(1).max(200).optional(),
      bindings: z.record(BindingExpr).optional(),
    })
    .strict()
  export type PatchDockSlot = z.infer<typeof PatchDockSlot>

  export const PatchBlueprintRequest = z
    .object({
      title: z.string().min(1).max(200).optional(),
      subtitle: z.string().min(1).max(300).optional(),
      theme: z
        .object({
          archetype: ThemeArchetype.optional(),
          polarity: ThemePolarity.optional(),
          accentMood: z.string().min(1).max(64).nullable().optional(),
          density: ThemeDensity.optional(),
          motion: ThemeMotion.optional(),
        })
        .strict()
        .optional(),
      centerpieceKind: CenterpieceKind.optional(),
      centerpiece: z
        .object({
          kind: CenterpieceKind.optional(),
          aspectRatio: z.enum(['square', 'wide']).optional(),
          title: z.string().min(1).max(120).optional(),
          subtitle: z.string().min(1).max(200).optional(),
          bindings: z.record(BindingExpr).optional(),
        })
        .strict()
        .optional(),
      dockKinds: z.array(DockWidgetKind).min(1).max(4).optional(),
      dockSlots: z.array(PatchDockSlot).min(1).max(4).optional(),
    })
    .strict()
  export type PatchBlueprintRequest = z.infer<typeof PatchBlueprintRequest>

  export const SeedCockpitDatasetRequest = Automation.AdviceSeedDataset
  export type SeedCockpitDatasetRequest = z.infer<typeof SeedCockpitDatasetRequest>

  export const CompileCockpitResponse = z
    .object({
      blueprint: CockpitBlueprint,
      profile: DryRunProfile,
      cached: z.boolean(),
    })
    .strict()
  export type CompileCockpitResponse = z.infer<typeof CompileCockpitResponse>

  export const CockpitFrameResponse = z
    .object({
      blueprint: CockpitBlueprint,
      profile: DryRunProfile,
      frame: CockpitFrame,
      ir: Automation.FlowIR,
    })
    .strict()
  export type CockpitFrameResponse = z.infer<typeof CockpitFrameResponse>
}

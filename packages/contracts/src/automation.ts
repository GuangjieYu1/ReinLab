// 56 · 自动化引擎工作台前后端共用 wire 契约（schemaVersion=1）。
// 所有 schema 都是 strict：未知字段拒绝；TS 类型由同一份 Zod 推导。
import { z } from 'zod'

export namespace Automation {
  export type Id = string
  export const Id = z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/, '语义 ID 必须以字母开头，仅含字母数字、下划线和短横线，最多 64 字符。')
  export type U = string
  export const U = z.string().uuid()
  export type T = string
  export const T = z.string().datetime({ offset: true })
  export type Hash = string
  export const Hash = z.string().regex(/^[0-9a-f]{64}$/, '摘要必须是 64 位小写十六进制。')
  export type Scalar = null | boolean | number | string
  export const Scalar: z.ZodType<Scalar> = z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
  ])
  export const SchemaVersion = z.literal(1)
  export type SchemaVersion = z.infer<typeof SchemaVersion>
  export const MAX_NODES = 128
  export const MAX_EDGES = 256

  export type Field = {
    id: Id
    type: 'float' | 'int' | 'text' | 'bool' | 'timestamp'
    nullable: boolean
    unit?: string
    role?: 'entity_id' | 'event_time' | 'metric' | 'anomaly_score' | 'raw_evidence'
  }
  const FieldType = z.enum(['float', 'int', 'text', 'bool', 'timestamp'])
  const FieldRole = z.enum(['entity_id', 'event_time', 'metric', 'anomaly_score', 'raw_evidence'])
  export const Field = z
    .object({
      id: Id,
      type: FieldType,
      nullable: z.boolean(),
      unit: z.string().min(1).max(64).optional(),
      role: FieldRole.optional(),
    })
    .strict()

  export type FnName =
    | 'add'
    | 'sub'
    | 'mul'
    | 'div'
    | 'abs'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'eq'
    | 'and'
    | 'or'
    | 'not'
    | 'coalesce'
    | 'lower'
    | 'trim'
    | 'if'
  export type Expr =
    | { lit: Scalar }
    | { col: Id }
    | { fn: FnName; args: Expr[] }
  const FnNameSchema = z.enum([
    'add',
    'sub',
    'mul',
    'div',
    'abs',
    'gt',
    'gte',
    'lt',
    'lte',
    'eq',
    'and',
    'or',
    'not',
    'coalesce',
    'lower',
    'trim',
    'if',
  ])
  export const Expr: z.ZodType<Expr> = z.lazy(() =>
    z.union([
      z.object({ lit: Scalar }).strict(),
      z.object({ col: Id }).strict(),
      z
        .object({
          fn: FnNameSchema,
          args: z.array(Expr).min(1).max(16),
        })
        .strict(),
    ]),
  )

  export type Measure = {
    as: Id
    fn: 'count' | 'distinct_count' | 'sum' | 'mean' | 'min' | 'max' | 'last' | 'std'
    col?: Id
  }
  const MeasureFn = z.enum(['count', 'distinct_count', 'sum', 'mean', 'min', 'max', 'last', 'std'])
  export const Measure = z
    .object({
      as: Id,
      fn: MeasureFn,
      col: Id.optional(),
    })
    .strict()
  export type Measures = Measure[]
  export const Measures = z.array(Measure).min(1).max(32)

  export type Policy = {
    m: number
    n: number
    recoverCount: number
    cooldownSec: number
    flapWindowSec: number
    maxTransitions: number
  }
  export const Policy = z
    .object({
      m: z.number().int().min(1).max(60),
      n: z.number().int().min(1).max(60),
      recoverCount: z.number().int().min(1).max(60),
      cooldownSec: z.number().int().min(0).max(31_536_000),
      flapWindowSec: z.number().int().min(0).max(31_536_000),
      maxTransitions: z.number().int().min(2).max(120),
    })
    .strict()
    .refine((p) => p.m <= p.n, { message: 'm 不能超过 n。', path: ['m'] })

  export type SourceTableConfig = { dataset: Id; fields: Field[]; lookbackSec: number }
  export const SourceTableConfig = z
    .object({
      dataset: Id,
      fields: z.array(Field).min(1).max(128),
      lookbackSec: z.number().int().min(1).max(31_536_000),
    })
    .strict()
  export type SourceHttpConfig = {
    connector: 'opensky' | 'hn' | 'arxiv' | 'baidu_hot' | 'bilibili_hot'
    region?: Id
    topic?: Id
    fields: Field[]
  }
  export const SourceHttpConfig = z
    .object({
      connector: z.enum(['opensky', 'hn', 'arxiv', 'baidu_hot', 'bilibili_hot']),
      region: Id.optional(),
      topic: Id.optional(),
      fields: z.array(Field).min(1).max(128),
    })
    .strict()
  export type SourceSysEventsConfig = { windowSec: number }
  export const SourceSysEventsConfig = z
    .object({ windowSec: z.number().int().min(1).max(31_536_000) })
    .strict()
  export type FilterConfig = {
    where: Expr
    near?: { score: Expr; cut: number; margin: number }
    dedup?: { keys: Id[]; orderBy: Id; keep: 'first' | 'last' }
  }
  export const FilterConfig = z
    .object({
      where: Expr,
      near: z
        .object({
          score: Expr,
          cut: z.number().finite(),
          margin: z.number().finite().min(0),
        })
        .strict()
        .optional(),
      dedup: z
        .object({
          keys: z.array(Id).min(1).max(32),
          orderBy: Id,
          keep: z.enum(['first', 'last']),
        })
        .strict()
        .optional(),
    })
    .strict()
  export type DeriveConfig = { assign: { as: Field; expr: Expr }[] }
  export const DeriveConfig = z
    .object({
      assign: z
        .array(z.object({ as: Field, expr: Expr }).strict())
        .min(1)
        .max(64),
    })
    .strict()
  export type LookupBaselineConfig = {
    dataset: Id
    keys: Id[]
    time: Id
    value: Id
    as: Id
    maxAgeSec: number
  }
  export const LookupBaselineConfig = z
    .object({
      dataset: Id,
      keys: z.array(Id).min(1).max(16),
      time: Id,
      value: Id,
      as: Id,
      maxAgeSec: z.number().int().min(1).max(31_536_000),
    })
    .strict()
  export type WindowAggConfig = {
    keys: Id[]
    time: Id
    widthSec: number
    stepSec: number
    measures: Measures
  }
  const WindowAggConfigBase = z
    .object({
      keys: z.array(Id).min(1).max(16),
      time: Id,
      widthSec: z.number().int().min(1).max(31_536_000),
      stepSec: z.number().int().min(1).max(31_536_000),
      measures: Measures,
    })
    .strict()
  export const WindowAggConfig = WindowAggConfigBase.refine((c) => c.widthSec >= c.stepSec, {
    message: '窗口宽度必须不小于步长。',
    path: ['widthSec'],
  })
  export type GroupAggConfig = { keys: Id[]; measures: Measures }
  export const GroupAggConfig = z
    .object({
      keys: z.array(Id).min(1).max(16),
      measures: Measures,
    })
    .strict()
  export type RuleEvalConfig = {
    ruleId: Id
    entity: Id[]
    time: Id
    score: Expr
    direction: 'high' | 'low'
    threshold: number
    recover: number
    nearMargin: number
    policy: Policy
  }
  const RuleEvalConfigBase = z
    .object({
      ruleId: Id,
      entity: z.array(Id).min(1).max(8),
      time: Id,
      score: Expr,
      direction: z.enum(['high', 'low']),
      threshold: z.number().finite(),
      recover: z.number().finite(),
      nearMargin: z.number().finite().min(0),
      policy: Policy,
    })
    .strict()
  export const RuleEvalConfig = RuleEvalConfigBase.refine(
    (c) => (c.direction === 'high' ? c.recover < c.threshold : c.recover > c.threshold),
    { message: '恢复线必须严格位于安全侧。', path: ['recover'] },
  )
  export type AlertSinkConfig = { channel: 'inbox' }
  export const AlertSinkConfig = z.object({ channel: z.literal('inbox') }).strict()
  export type PythonSandboxConfig = {
    programHash: Hash
    inputs: Id[]
    outputs: Field[]
    timeoutSec: number
  }
  export const PythonSandboxConfig = z
    .object({
      programHash: Hash,
      inputs: z.array(Id).min(1).max(64),
      outputs: z.array(Field).min(1).max(64),
      timeoutSec: z.number().int().min(1).max(30),
    })
    .strict()

  export type Config = {
    source_table: SourceTableConfig
    source_http: SourceHttpConfig
    source_sys_events: SourceSysEventsConfig
    filter: FilterConfig
    derive: DeriveConfig
    lookup_baseline: LookupBaselineConfig
    window_agg: WindowAggConfig
    group_agg: GroupAggConfig
    rule_eval: RuleEvalConfig
    alert_sink: AlertSinkConfig
    python_sandbox: PythonSandboxConfig
  }
  export type ConfigKind = keyof Config

  export const ConfigSchemas = {
    source_table: SourceTableConfig,
    source_http: SourceHttpConfig,
    source_sys_events: SourceSysEventsConfig,
    filter: FilterConfig,
    derive: DeriveConfig,
    lookup_baseline: LookupBaselineConfig,
    window_agg: WindowAggConfig,
    group_agg: GroupAggConfig,
    rule_eval: RuleEvalConfig,
    alert_sink: AlertSinkConfig,
    python_sandbox: PythonSandboxConfig,
  } as const

  export type NodeSpec = {
    [K in ConfigKind]: { id: Id; kind: K; title: string; config: Config[K]; inspect?: Id }
  }[ConfigKind]
  export const NodeSpec = z.discriminatedUnion('kind', [
    z.object({ id: Id, kind: z.literal('source_table'), title: z.string().min(1).max(120), config: SourceTableConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('source_http'), title: z.string().min(1).max(120), config: SourceHttpConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('source_sys_events'), title: z.string().min(1).max(120), config: SourceSysEventsConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('filter'), title: z.string().min(1).max(120), config: FilterConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('derive'), title: z.string().min(1).max(120), config: DeriveConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('lookup_baseline'), title: z.string().min(1).max(120), config: LookupBaselineConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('window_agg'), title: z.string().min(1).max(120), config: WindowAggConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('group_agg'), title: z.string().min(1).max(120), config: GroupAggConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('rule_eval'), title: z.string().min(1).max(120), config: RuleEvalConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('alert_sink'), title: z.string().min(1).max(120), config: AlertSinkConfig, inspect: Id.optional() }).strict(),
    z.object({ id: Id, kind: z.literal('python_sandbox'), title: z.string().min(1).max(120), config: PythonSandboxConfig, inspect: Id.optional() }).strict(),
  ])

  export type Edge = { id: Id; from: Id; to: Id; port: 'out' | 'rejected' }
  export const Edge = z
    .object({
      id: Id,
      from: Id,
      to: Id,
      port: z.enum(['out', 'rejected']),
    })
    .strict()

  export type TapAt = 'pre_aggregate' | 'rejected_rows' | 'pre_overwrite' | 'post_output'
  export const TapAt = z.enum(['pre_aggregate', 'rejected_rows', 'pre_overwrite', 'post_output'])
  export type Tap = { id: Id; nodeId: Id; at: TapAt; columns: Id[]; ttlDays: number }
  export const Tap = z
    .object({
      id: Id,
      nodeId: Id,
      at: TapAt,
      columns: z.array(Id).max(64),
      ttlDays: z.number().int().min(1).max(90),
    })
    .strict()

  export type Loss =
    | 'AGGREGATION_DROPS_GRANULARITY'
    | 'FILTER_DROPS_NEAR_MISS'
    | 'FILTER_DROPS_OUTLIER'
    | 'COLUMN_OVERWRITTEN'
    | 'DEDUP_DROPS_CONFLICTING_ROWS'
  export const Loss = z.enum([
    'AGGREGATION_DROPS_GRANULARITY',
    'FILTER_DROPS_NEAR_MISS',
    'FILTER_DROPS_OUTLIER',
    'COLUMN_OVERWRITTEN',
    'DEDUP_DROPS_CONFLICTING_ROWS',
  ])
  export type Suppression = { nodeId: Id; code: Loss; field: Id; semanticHash: Hash }
  export const Suppression = z
    .object({
      nodeId: Id,
      code: Loss,
      field: Id,
      semanticHash: Hash,
    })
    .strict()

  export type Trigger =
    | { kind: 'manual' | 'ingest' }
    | { kind: 'cron'; utc: string; enabled: boolean }
  export const Trigger = z.union([
    z.object({ kind: z.enum(['manual', 'ingest']) }).strict(),
    z
      .object({
        kind: z.literal('cron'),
        utc: z.string().min(1).max(80),
        enabled: z.boolean(),
      })
      .strict(),
  ])

  export type FlowIR = {
    schemaVersion: 1
    nodes: NodeSpec[]
    edges: Edge[]
    triggers: Trigger[]
    taps: Tap[]
    suppressedSentinels: Suppression[]
  }
  export const FlowIR = z
    .object({
      schemaVersion: SchemaVersion,
      nodes: z.array(NodeSpec).max(MAX_NODES),
      edges: z.array(Edge).max(MAX_EDGES),
      triggers: z.array(Trigger).max(16),
      taps: z.array(Tap).max(64),
      suppressedSentinels: z.array(Suppression).max(256),
    })
    .strict()

  export const EMPTY_IR: FlowIR = {
    schemaVersion: 1,
    nodes: [],
    edges: [],
    triggers: [],
    taps: [],
    suppressedSentinels: [],
  }

  export type ParamOp = {
    [K in ConfigKind]: {
      op: 'setParams'
      id: Id
      kind: K
      changes: Partial<Config[K]>
    }
  }[ConfigKind]
  const ChangesSchemas: { [K in ConfigKind]: z.ZodTypeAny } = {
    source_table: SourceTableConfig.partial().strict(),
    source_http: SourceHttpConfig.partial().strict(),
    source_sys_events: SourceSysEventsConfig.partial().strict(),
    filter: FilterConfig.partial().strict(),
    derive: DeriveConfig.partial().strict(),
    lookup_baseline: LookupBaselineConfig.partial().strict(),
    window_agg: WindowAggConfigBase.partial().strict(),
    group_agg: GroupAggConfig.partial().strict(),
    rule_eval: RuleEvalConfigBase.partial().strict(),
    alert_sink: AlertSinkConfig.partial().strict(),
    python_sandbox: PythonSandboxConfig.partial().strict(),
  }
  const ParamOp = z.union(
    (Object.keys(ChangesSchemas) as ConfigKind[]).map((kind) =>
      z
        .object({
          op: z.literal('setParams'),
          id: Id,
          kind: z.literal(kind),
          changes: ChangesSchemas[kind],
        })
        .strict(),
    ) as [any, any, ...any[]],
  )

  export type FlowPatchOp =
    | ParamOp
    | { op: 'addNode'; node: NodeSpec }
    | { op: 'removeNode'; id: Id }
    | { op: 'rename'; id: Id; title: string }
    | { op: 'connect'; edge: Edge }
    | { op: 'disconnect'; id: Id }
    | { op: 'attachTap'; tap: Tap }
    | { op: 'detachTap'; id: Id }
    | { op: 'suppress'; key: Suppression }
    | { op: 'unsuppress'; key: Suppression }
    | { op: 'setTrigger'; trigger: Trigger }
    | { op: 'removeTrigger'; kind: Trigger['kind'] }
  export const FlowPatchOp = z.union([
    ParamOp,
    z.object({ op: z.literal('addNode'), node: NodeSpec }).strict(),
    z.object({ op: z.literal('removeNode'), id: Id }).strict(),
    z.object({ op: z.literal('rename'), id: Id, title: z.string().min(1).max(120) }).strict(),
    z.object({ op: z.literal('connect'), edge: Edge }).strict(),
    z.object({ op: z.literal('disconnect'), id: Id }).strict(),
    z.object({ op: z.literal('attachTap'), tap: Tap }).strict(),
    z.object({ op: z.literal('detachTap'), id: Id }).strict(),
    z.object({ op: z.literal('suppress'), key: Suppression }).strict(),
    z.object({ op: z.literal('unsuppress'), key: Suppression }).strict(),
    z.object({ op: z.literal('setTrigger'), trigger: Trigger }).strict(),
    z.object({ op: z.literal('removeTrigger'), kind: z.enum(['manual', 'ingest', 'cron']) }).strict(),
  ])
  export type Patch = { baseVersion: number | null; expectedRev: number; ops: FlowPatchOp[] }
  export const Patch = z
    .object({
      baseVersion: z.number().int().min(1).nullable(),
      expectedRev: z.number().int().min(0),
      ops: z.array(FlowPatchOp).min(1).max(64),
    })
    .strict()

  export type Observation = {
    sourceKey: string
    revision: number
    eventTime: T
    entityKey: string
    metric: 'depart_delay_min' | 'net_rask_cny'
    value: number
    unit: 'min' | 'CNY/ASK'
    route: string
    flightDate: string
    flightNo: string
    leadMinutes: number
    cabinMix?: string
    rawEvidence: string
  }
  export const Observation = z
    .object({
      sourceKey: z.string().min(1).max(200),
      revision: z.number().int().min(1).max(1_000_000),
      eventTime: T,
      entityKey: z
        .string()
        .min(1)
        .max(160)
        .refine(
          (s) => new TextEncoder().encode(s).length <= 160 && !/[\u0000-\u001f\u007f]/.test(s),
          'entityKey 最长 160 UTF-8 字节且禁止控制字符。',
        ),
      metric: z.enum(['depart_delay_min', 'net_rask_cny']),
      value: z.number().finite(),
      unit: z.enum(['min', 'CNY/ASK']),
      route: z.string().min(1).max(32),
      flightDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      flightNo: z.string().min(1).max(32),
      leadMinutes: z.number().int().min(0).max(100_000),
      cabinMix: z.string().min(1).max(64).optional(),
      rawEvidence: z.string().min(1).max(2000),
    })
    .strict()
  export const IngestRequest = z
    .object({
      batchId: z.string().regex(/^[-A-Za-z0-9_.:]{1,200}$/),
      records: z.array(Observation).min(1).max(500),
    })
    .strict()

  export type Issue = { code: string; nodeId?: Id; field?: Id; message: string; retryable: boolean }
  export const Issue = z
    .object({
      code: z.string().min(1).max(120),
      nodeId: Id.optional(),
      field: Id.optional(),
      message: z.string().max(1000),
      retryable: z.boolean(),
    })
    .strict()

  export type Job = {
    jobId: U
    dossierId: U
    state: 'queued' | 'running' | 'succeeded' | 'failed'
    runId?: U
    diffId?: U
    issues?: Issue[]
    result?: unknown
  }
  export const Job = z
    .object({
      jobId: U,
      dossierId: U,
      state: z.enum(['queued', 'running', 'succeeded', 'failed']),
      runId: U.optional(),
      diffId: U.optional(),
      issues: z.array(Issue).optional(),
      result: z.unknown().optional(),
    })
    .strict()

  export type Run = {
    runId: U
    dossierId: U
    mode: 'live' | 'bootstrap' | 'dry_run' | 'shadow'
    flowVersion: number | null
    rev: number
    irHash: Hash
    state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
    startedAt: T
    endedAt?: T | null
    issues: Issue[]
  }
  export const Run = z
    .object({
      runId: U,
      dossierId: U,
      mode: z.enum(['live', 'bootstrap', 'dry_run', 'shadow']),
      flowVersion: z.number().int().min(1).nullable(),
      rev: z.number().int().min(1),
      irHash: Hash,
      state: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
      startedAt: T,
      endedAt: T.nullable().optional(),
      issues: z.array(Issue),
    })
    .strict()

  export type Row = { _row_uid: Hash; values: Record<Id, Scalar> }
  export const Row = z
    .object({
      _row_uid: Hash,
      values: z.record(Scalar),
    })
    .strict()

  export const Page = <T extends z.ZodTypeAny>(item: T) =>
    z.object({ items: z.array(item), nextCursor: z.string().nullable() }).strict()

  export type NodeStatsSketch = {
    v: 1
    field: Id | null
    inRows: number
    outRows: number
    rejected: number
    errors: number
    nullRate: number | null
    min: number | null
    max: number | null
    mean: number | null
    std: number | null
    p50: number | null
    p95: number | null
    p99: number | null
    bins: number[]
  }
  export const NodeStatsSketch = z
    .object({
      v: z.literal(1),
      field: Id.nullable(),
      inRows: z.number().int().min(0),
      outRows: z.number().int().min(0),
      rejected: z.number().int().min(0),
      errors: z.number().int().min(0),
      nullRate: z.number().nullable(),
      min: z.number().nullable(),
      max: z.number().nullable(),
      mean: z.number().nullable(),
      std: z.number().nullable(),
      p50: z.number().nullable(),
      p95: z.number().nullable(),
      p99: z.number().nullable(),
      bins: z.array(z.number().int().min(0)).length(16),
    })
    .strict()

  export type CellTransformStep = {
    stepId: Id
    nodeId: Id
    _row_uid: Hash
    field: Id
    op: string
    args: Scalar[]
    result: Scalar
    unit?: string
    parents: { nodeId: Id; uid: Hash; field: Id }[]
    baseline?: { key: string; asOf: T; ref: Hash }
    error?: string
  }
  export const CellTransformStep = z
    .object({
      stepId: Id,
      nodeId: Id,
      _row_uid: Hash,
      field: Id,
      op: z.string().min(1).max(64),
      args: z.array(Scalar).max(32),
      result: Scalar,
      unit: z.string().max(64).optional(),
      parents: z
        .array(z.object({ nodeId: Id, uid: Hash, field: Id }).strict())
        .max(64),
      baseline: z
        .object({ key: z.string().max(512), asOf: T, ref: Hash })
        .strict()
        .optional(),
      error: z.string().max(300).optional(),
    })
    .strict()

  export type TraceRef = {
    nodeId: Id
    uid: Hash
    entityKey: string
    tier: 'A' | 'B'
    ref: Hash
    reasons: string[]
    parentCount: number
    truncated: boolean
  }
  export const TraceRef = z
    .object({
      nodeId: Id,
      uid: Hash,
      entityKey: z.string().max(160),
      tier: z.enum(['A', 'B']),
      ref: Hash,
      reasons: z.array(z.string().max(120)).max(32),
      parentCount: z.number().int().min(0),
      truncated: z.boolean(),
    })
    .strict()

  export type SentinelView = {
    key: Suppression
    count: number
    denominator: number
    sampleUids: Hash[]
    why: string
    recommendedAt: TapAt
    suppressed: boolean
    coverage: number | null
  }
  export const SentinelView = z
    .object({
      key: Suppression,
      count: z.number().int().min(0),
      denominator: z.number().int().min(0),
      sampleUids: z.array(Hash).max(3),
      why: z.string().max(1000),
      recommendedAt: TapAt,
      suppressed: z.boolean(),
      coverage: z.number().nullable(),
    })
    .strict()

  export type RiskReport = {
    kind: 'automation_risk'
    id: U
    incidentId: U
    runId: U
    dossierId: U
    dossierTitle: string
    flowVersion: number
    nodeId: Id
    ruleId: Id
    entityKey: string
    severity: 'warning' | 'critical'
    title: string
    score: number
    threshold: number
    unit: string
    at: T
    readAt: T | null
    href: string
  }
  export const RiskReport = z
    .object({
      kind: z.literal('automation_risk'),
      id: U,
      incidentId: U,
      runId: U,
      dossierId: U,
      dossierTitle: z.string().max(300),
      flowVersion: z.number().int().min(1),
      nodeId: Id,
      ruleId: Id,
      entityKey: z.string().max(160),
      severity: z.enum(['warning', 'critical']),
      title: z.string().max(500),
      score: z.number().finite(),
      threshold: z.number().finite(),
      unit: z.string().max(64),
      at: T,
      readAt: T.nullable(),
      href: z.string().min(1).max(2000),
    })
    .strict()

  export type LegacyTaskReport = {
    runId: string
    dossierId: string
    dossierTitle: string
    state: string
    endedAt: string | null
    reason: string | null
    produced: { layers: number; findings: number }
  }
  export type ReportsResponse = {
    items: LegacyTaskReport[]
    risks: RiskReport[]
    unreadRiskCount: number
    nextRiskCursor: string | null
  }

  export type Verdict = 'TP' | 'FP' | 'TN' | 'FN' | 'U+' | 'U-' | 'UNKNOWN'
  export const Verdict = z.enum(['TP', 'FP', 'TN', 'FN', 'U+', 'U-', 'UNKNOWN'])

  export type Transition = {
    runId: U
    ruleId: Id
    entityKey: string
    before: Verdict
    after: Verdict
    oldScore: number | null
    newScore: number | null
    why: string
    traceRefs: Hash[]
  }
  export const Transition = z
    .object({
      runId: U,
      ruleId: Id,
      entityKey: z.string().max(160),
      before: Verdict,
      after: Verdict,
      oldScore: z.number().finite().nullable(),
      newScore: z.number().finite().nullable(),
      why: z.string().max(1000),
      traceRefs: z.array(Hash).max(32),
    })
    .strict()

  export type ReleaseGate = {
    status: 'PASS' | 'BLOCKED_TP_REGRESSION' | 'BLOCKED_INCOMPLETE' | 'STALE'
    goldenTpTotal: number
    goldenTpMissed: number
    missing: string[]
    basisHash: Hash
  }
  export const ReleaseGate = z
    .object({
      status: z.enum(['PASS', 'BLOCKED_TP_REGRESSION', 'BLOCKED_INCOMPLETE', 'STALE']),
      goldenTpTotal: z.number().int().min(0),
      goldenTpMissed: z.number().int().min(0),
      missing: z.array(z.string().max(500)),
      basisHash: Hash,
    })
    .strict()

  export type ReplayDiff = {
    diffId: U
    baseVersion: number | null
    draftHash: Hash
    runCount: number
    matrix: { before: Verdict; after: Verdict; count: number }[]
    target: Transition | null
    releaseGate: ReleaseGate
  }
  export const ReplayDiff = z
    .object({
      diffId: U,
      baseVersion: z.number().int().min(1).nullable(),
      draftHash: Hash,
      runCount: z.number().int().min(0),
      matrix: z.array(z.object({ before: Verdict, after: Verdict, count: z.number().int().min(0) }).strict()),
      target: Transition.nullable(),
      releaseGate: ReleaseGate,
    })
    .strict()

  export type NodeView = {
    id: Id
    health: 'idle' | 'running' | 'ok' | 'warning' | 'critical' | 'unknown'
    sketch: NodeStatsSketch | null
    trend: (number | null)[]
    sentinels: SentinelView[]
    taps: { id: Id; state: string; uri: string; droppedRows: number }[]
    traceCount: number
  }
  export type EdgeView = { id: Id; rows: number | null; rowsPerSec: number | null; lastAt: T | null }
  export type CanvasExecutionOverlay = {
    schemaVersion: 1
    dossierId: U
    irHash: Hash
    asOf: T
    seq: number
    nodes: NodeView[]
    edges: EdgeView[]
    issues: Issue[]
    mode:
      | { mode: 'dry_run'; runId: U; rev: number }
      | { mode: 'historical_run'; runId: U; flowVersion: number }
      | {
          mode: 'replay_diff'
          runId: U
          diffId: U
          beforeHash: Hash
          afterHash: Hash
          beforeNodes: NodeView[]
          beforeEdges: EdgeView[]
          summary: ReplayDiff
        }
      | { mode: 'live_sys_topology'; cursor: string; readonly: true }
  }

  export type OnCallDiagnosticBundle = {
    incidentId: U
    runId: U
    flowVersion: number
    entityKey: string
    ruleId: Id
    nodeId: Id
    at: T
    rule: RuleEvalConfig
    votes: { at: T; score: number | null; hit: boolean | null }[]
    steps: CellTransformStep[]
    stats: NodeStatsSketch | null
    losses: Loss[]
    evidence: { id: Id; ref: Hash; path: string }[]
    missing: string[]
    truncated: boolean
  }
  export const OnCallDiagnosticBundle = z
    .object({
      incidentId: U,
      runId: U,
      flowVersion: z.number().int().min(1),
      entityKey: z.string().max(160),
      ruleId: Id,
      nodeId: Id,
      at: T,
      rule: RuleEvalConfig,
      votes: z.array(z.object({ at: T, score: z.number().finite().nullable(), hit: z.boolean().nullable() }).strict()),
      steps: z.array(CellTransformStep),
      stats: NodeStatsSketch.nullable(),
      losses: z.array(Loss),
      evidence: z.array(z.object({ id: Id, ref: Hash, path: z.string().max(300) }).strict()),
      missing: z.array(z.string().max(300)),
      truncated: z.boolean(),
    })
    .strict()

  export type AdviceBlueprintPatch = {
    title?: string
    subtitle?: string
    archetype?: 'atc' | 'editorial' | 'rhine' | 'wandering'
    polarity?: 'dark' | 'light'
    accentMood?: 'emerald_radar' | 'vermilion_press' | 'rhine_amber' | 'moss_crimson' | 'ice_cyan'
    density?: 'war_room' | 'balanced' | 'editorial_calm'
    motion?: 'relay_step' | 'hydro_glide' | 'crisp_spring'
    centerpieceKind?: 'POLAR_RADAR' | 'FORCE_CONSTELLATION' | 'MULTI_AXIS_TELEMETRY_SCOPE'
    dockKinds?: ('SPARK_BAND_SERIES' | 'RANKED_DEVIATION_BAR' | 'DISTRIBUTION_HISTO_HEAT' | 'EVENT_LOG_WATERFALL')[]
  }
  export const AdviceBlueprintPatch = z
    .object({
      title: z.string().min(1).max(200).optional(),
      subtitle: z.string().min(1).max(300).optional(),
      archetype: z.enum(['atc', 'editorial', 'rhine', 'wandering']).optional(),
      polarity: z.enum(['dark', 'light']).optional(),
      accentMood: z
        .enum(['emerald_radar', 'vermilion_press', 'rhine_amber', 'moss_crimson', 'ice_cyan'])
        .optional(),
      density: z.enum(['war_room', 'balanced', 'editorial_calm']).optional(),
      motion: z.enum(['relay_step', 'hydro_glide', 'crisp_spring']).optional(),
      centerpieceKind: z
        .enum(['POLAR_RADAR', 'FORCE_CONSTELLATION', 'MULTI_AXIS_TELEMETRY_SCOPE'])
        .optional(),
      dockKinds: z
        .array(
          z.enum([
            'SPARK_BAND_SERIES',
            'RANKED_DEVIATION_BAR',
            'DISTRIBUTION_HISTO_HEAT',
            'EVENT_LOG_WATERFALL',
          ]),
        )
        .min(1)
        .max(4)
        .optional(),
    })
    .strict()

  export type AdviceSeedRow = {
    entityKey: string
    label?: string
    sublabel?: string
    value: number
    baseline?: number
    extra?: Record<string, string | number | boolean>
  }
  export type AdviceSeedDataset = {
    dataset: Id
    metric: string
    unit: string
    rows: AdviceSeedRow[]
  }
  export const AdviceSeedDataset = z
    .object({
      dataset: Id,
      metric: z.string().min(1).max(128),
      unit: z.string().min(1).max(64),
      rows: z
        .array(
          z
            .object({
              entityKey: z.string().min(1).max(160),
              label: z.string().min(1).max(160).optional(),
              sublabel: z.string().min(1).max(160).optional(),
              value: z.number().finite(),
              baseline: z.number().finite().optional(),
              extra: z.record(z.union([z.string(), z.number().finite(), z.boolean()])).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(128),
    })
    .strict()

  export type SelectionContext = {
    mode: 'single' | 'marquee'
    nodeIds: string[]
    summary?: string
    focusedEntityKey?: string
  }
  export const SelectionContext = z
    .object({
      mode: z.enum(['single', 'marquee']),
      nodeIds: z.array(z.string().min(1).max(128)).max(64),
      summary: z.string().max(400).optional(),
      focusedEntityKey: z.string().max(160).optional(),
    })
    .strict()

  export type AdviceSwarmScout = {
    query: string
    reason: string
  }
  export const AdviceSwarmScout = z
    .object({
      query: z.string().min(1).max(240),
      reason: z.string().min(1).max(400),
    })
    .strict()

  export type Advice = {
    claims: { text: string; evidenceIds: Id[] }[]
    missing: string[]
    ops: FlowPatchOp[]
    tool?: { name: 'run_replay_diff'; targetRunId: U }
    reply?: string
    questions?: string[]
    blueprintPatch?: AdviceBlueprintPatch
    seedDataset?: AdviceSeedDataset
    suggestSwarmScout?: AdviceSwarmScout
  }
  export const Advice = z
    .object({
      claims: z
        .array(
          z
            .object({
              text: z.string().min(1).max(1200),
              evidenceIds: z.array(Id).max(64),
            })
            .strict(),
        )
        .max(32),
      missing: z.array(z.string().max(300)).max(32),
      ops: z.array(FlowPatchOp).max(64),
      tool: z
        .object({
          name: z.literal('run_replay_diff'),
          targetRunId: U,
        })
        .strict()
        .optional(),
      reply: z.string().min(1).max(4000).optional(),
      questions: z.array(z.string().min(1).max(240)).max(4).optional(),
      blueprintPatch: AdviceBlueprintPatch.optional(),
      seedDataset: AdviceSeedDataset.optional(),
      suggestSwarmScout: AdviceSwarmScout.optional(),
    })
    .strict()

  export type Usage = {
    inputTokens: number | null
    outputTokens: number | null
    known: boolean
  }
  export const Usage = z
    .object({
      inputTokens: z.number().int().min(0).nullable(),
      outputTokens: z.number().int().min(0).nullable(),
      known: z.boolean(),
    })
    .strict()

  export type BaselineResponse = {
    keys: string[]
    asOf: T
    value: number
    unit: string
    sampleCount: number
    expiresAt: T
  }
  export const BaselineResponse = z
    .object({
      keys: z.array(z.string().max(160)).max(16),
      asOf: T,
      value: z.number().finite(),
      unit: z.string().max(64),
      sampleCount: z.number().int().min(0),
      expiresAt: T,
    })
    .strict()

  export type FlowDetail = {
    dossierId: U
    title: string
    kind?: 'user' | 'template' | 'system'
    slug?: string | null
    readonly: boolean
    activeVersion: number | null
    rev: number
    baseVersion: number | null
    hash: Hash
    ir: FlowIR
    issues: Issue[]
    capabilities: Record<string, boolean>
  }
  export type FlowSummary = { dossierId: U; title: string; activeVersion: number | null; rev: number; hash: Hash }
  export type VersionSummary = { version: number; hash: Hash; at: T }
  export type JobResultEnsure = { dossierId: U; version: number; diffId?: U }
  export type PublishResult = { flowVersion: number; hash: Hash; publishedAt: T }
  export type LabelInput = {
    runId: U
    ruleId: Id
    entityKey: string
    label: 'golden_tp' | 'fp' | 'positive' | 'negative'
    reason: string
    evidenceRef: Hash
  }
  export const LabelInput = z
    .object({
      runId: U,
      ruleId: Id,
      entityKey: z.string().min(1).max(160),
      label: z.enum(['golden_tp', 'fp', 'positive', 'negative']),
      reason: z.string().min(1).max(1000),
      evidenceRef: Hash,
    })
    .strict()

  export type SystemNode = {
    id: string
    kind: string
    title: string
    dossierId?: U
    bench?: string
  }
  export const SystemNode = z
    .object({
      id: z.string().min(1).max(300),
      kind: z.string().min(1).max(64),
      title: z.string().max(300),
      dossierId: U.optional(),
      bench: z.string().max(40).optional(),
    })
    .passthrough()
  export type SystemEdge = {
    id: string
    from: string
    to: string
    kind: string
  }
  export const SystemEdge = z
    .object({
      id: z.string().min(1).max(300),
      from: z.string().min(1).max(300),
      to: z.string().min(1).max(300),
      kind: z.string().min(1).max(64),
    })
    .passthrough()
  export type SystemGraph = { nodes: SystemNode[]; edges: SystemEdge[] }
  export const SystemGraph = z
    .object({ nodes: z.array(SystemNode), edges: z.array(SystemEdge) })
    .strict()
  export type Packet = {
    id: string
    kind: string
    at: T
    sourceTable: string
    sourceKey: string
    action: string
    state?: string
    dossierId: U
    bench: string
    runId?: U
    summary: string
    href?: string
  }
  export const Packet = z
    .object({
      id: z.string().min(1).max(300),
      kind: z.string().min(1).max(64),
      at: T,
      sourceTable: z.string().min(1).max(64),
      sourceKey: z.string().min(1).max(300),
      action: z.string().min(1).max(120),
      state: z.string().max(120).optional(),
      dossierId: U,
      bench: z.string().min(1).max(40),
      runId: U.optional(),
      summary: z.string().max(1000),
      href: z.string().min(1).max(2000).optional(),
    })
    .strict()
  export type SystemTopologyResponse = {
    graph: SystemGraph
    overlay: CanvasExecutionOverlay
    reset: boolean
    upserts?: Array<SystemNode | SystemEdge>
    removedIds?: string[]
  }
}

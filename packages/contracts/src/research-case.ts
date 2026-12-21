// 研究案卷工作台前后端共用契约（55a §6）。
// 只放类型，不放运行时代码；所有类型都挂在 Research 命名空间下，避免和既有同名类型冲突。
import type { BenchId, DossierSummary } from './dossier'
import type {
  SwarmContract,
  SwarmRoutePlan,
  SwarmRun,
  EvidencePackItem,
  Claim,
  Evidence,
  Review,
} from './swarm'

export namespace Research {
  export type Id = string
  export type Mode = SwarmContract['mode']
  export type Template = {
    slug: string
    formatLabel: string
    sections: string[]
    style: string
    lenses: string[]
    sample: string
    mode: Mode
  }
  export type Skill = Template & { builtin: boolean; revision: number }
  export type Blueprint = {
    sampleId: Id
    skill: Skill | null
    title: string
    formatLabel: string
    sections: string[]
    style: string
    sampleMarkdown: string
    routes: SwarmRoutePlan[]
    contract: SwarmContract
  }
  export type Turn = {
    revision: number
    message: string
    skillSlug?: string | null
    materialRefs?: string[]
  }
  export type Interview = {
    revision: number
    messages: { role: 'user' | 'assistant'; text: string }[]
    blueprintSample: Blueprint | null
    skillSlug?: string | null
    brief?: string
  }
  export type Launch = { revision: number; sampleId: Id }
  export type Started = { runId: Id; dossierId: Id; mode: Mode }
  export type Row = {
    dossier: DossierSummary
    caseKind: 'standalone' | 'delegation_aggregate'
    upstream: { bench: BenchId; dossierId: Id; title: string; available: boolean } | null
    activeMasterVersion: number | null
    updatedAt: string
  }
  export type Detail = Row & {
    interview: Interview
    deliverableBlueprint: Blueprint | null
    runs: (SwarmRun & { mode: Mode | null })[]
    compileSeq: string
    appliedSeq: string
    hasSources: boolean
  }
  export type Trigger = 'swarm' | 'lab' | 'manual' | 'lazy' | 'restore'
  export type Source = { kind: 'swarm' | 'lab'; runId: Id; version: number; hash: string }
  export type Citation = { id: string; sourceKeys: string[]; label: string }
  export type Gap = { id: string; kind: 'dispute' | 'unknown'; text: string; sourceKeys: string[] }
  export type Section = {
    id: string
    heading: string
    paragraphs: { id: string; text: string; citationIds: string[] }[]
  }
  export type Head = {
    version: number
    fromVersion: number | null
    title: string
    formatLabel: string
    createdAt: string
    triggerKind: Trigger
    changeSummary: string[]
  }
  export type Master = Head & {
    markdown: string
    structuredData: {
      sections: Section[]
      restoredFrom?: number
      engine: 'magpie' | 'template'
      blueprint: Blueprint | null
    }
    citations: Citation[]
    disputesAndUnknowns: Gap[]
    sourceRunIds: Source[]
  }
  export type Reading = {
    master: Master
    previousMarkdown: string | null
    previousCitations: Citation[]
  }
  export type Hit = {
    version: number
    sectionId: string
    heading: string
    paragraphId: string
    anchor: string
    domId: string
  }
  export type Entry = {
    key: string
    runId: Id
    deliveryVersion: number
    live: boolean
    reverseCitations: Hit[]
  } & (
    | {
        kind: 'claim'
        claim: Claim
        group: 'verified' | 'disputed' | 'other'
        reviews: Review[]
        evidenceKeys: string[]
      }
    | { kind: 'evidence'; evidence: Evidence; packKeys: string[] }
    | { kind: 'pack'; item: EvidencePackItem }
    | {
        kind: 'junk'
        junkId: string
        name: string
        reason: string
        sha256: string
        bytes: number
        downloadable: boolean
      }
    | { kind: 'lab'; iteration: number; metric: number; conclusion: string }
  )
  export type VaultQuery = {
    version?: number
    kind?: Entry['kind']
    runId?: Id
    key?: string
    cursor?: string
    limit?: number
  }
  export type Page<T> = { items: T[]; next: string | null }
  export type Seed = { key: string; description?: string }
  export type LabInput = {
    goal: string
    metricName: string
    direction: 'max' | 'min'
    evalCommand: ['python3', '-I', '-B', 'eval.py'] | ['node', 'eval.mjs']
    budgetCny: 0
    maxIterations: number
    maxSeconds: number
    timeoutSeconds: number
    seedRefs: Seed[]
    autoFuseMaster: boolean
    files: { path: string; content: string }[]
  }
  export type Lab = Omit<LabInput, 'files'> & {
    labRunId: Id
    dossierId: Id
    state: 'queued' | 'running' | 'cancelling' | 'completed' | 'cancelled' | 'failed'
    bestIteration: number | null
    bestMetric: number | null
    conclusion: string | null
    errorCode: string | null
    fuseRequested: boolean
    createdAt: string
    startedAt: string | null
    endedAt: string | null
  }
  export type Iteration = {
    iteration: number
    parentIteration: number | null
    hypothesis: string
    codeDiff: string
    stdout: string
    stderr: string
    metric: number | null
    decision: 'baseline' | 'kept' | 'reverted' | 'error'
    snapshotHash: string | null
    durationMs: number
    errorCode: string | null
    createdAt: string
  }
  export type Failure = { code: string; message: string; activeRunId?: Id; latest?: number }
}

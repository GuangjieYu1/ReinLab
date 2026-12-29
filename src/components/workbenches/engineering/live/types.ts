export type FaceId = '01' | '02' | '03' | '04' | '05';
export type MapTab = 'archify' | 'gitdiagram' | 'wiki' | 'codegraph' | 'rules' | 'projects';

export interface RepoItem {
  id: string;
  name: string;
  path: string;
  layer: 'ui' | 'api' | 'core' | 'data' | string;
  role: string;
  branch?: string;
  headSha?: string;
}

export interface WikiPage {
  id: string;
  slug: string;
  folder?: string;
  category?: string;
  title: string;
  filename: string;
  summary?: string;
  content: string;
  citations?: { raw: string; repoName: string; path: string; startLine: number; endLine: number }[];
  headings?: { id: string; text: string; level: number }[];
  updatedAt?: string;
}

export interface GraphNode {
  id: string;
  label: string;
  kind: 'rule' | 'boundary' | 'service' | 'entity' | string;
  repoId?: string;
  summary?: string;
  locked?: boolean;
  autoDistilled?: boolean;
  sourceId?: string;
  distilledAt?: string;
  severity?: 'hard' | 'warn' | string;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export interface GrillOption {
  key: 'A' | 'B' | 'C' | string;
  text: string;
  recommended?: boolean;
}

export interface ChangeDecision {
  id: string;
  question: string;
  options: (GrillOption | string)[];
  recommended?: string;
  chosenKey?: string;
  chosen?: string;
  customText?: string;
}

export interface ChangeOrder {
  id: string;
  title: string;
  status: 'discussing' | 'ready' | 'building' | 'in_review' | 'done' | string;
  round?: number;
  decisionHistory?: { round: number; decisions: ChangeDecision[] }[];
  channel?: string;
  author?: string;
  createdAt?: string;
  rawText: string;
  attachments?: { kind: 'image' | 'file'; name: string; url?: string }[];
  aiSummary?: string;
  brief?: {
    requirement: string;
    goal: string;
    approach: string;
  };
  codeTrace?: {
    ok?: boolean;
    realRepos?: string[];
    keyFiles?: string[];
    existingEndpoints?: string[];
    missingEndpoints?: string[];
    summary?: string;
  };
  impact?: {
    repos: string[];
    files: string[];
    sharedRisks: string[];
    ruleWarnings: { ruleId: string; severity: 'pass' | 'warn' | string; text: string }[];
  };
  decisions?: ChangeDecision[];
  plan?: {
    summary: string;
    briefMarkdown?: string;
    checklist: string[];
    worktreeSplits?: { repoName: string; repos?: string[]; title: string; summary?: string; allowPaths: string[]; order?: number }[];
  };
  linkedTaskIds?: string[];
  lockedRuleIds?: string[];
  parentTicketId?: string;
  pushedAt?: string;
  archived?: boolean;
  archivedAt?: string;
  verificationFeedback?: VerifyFeedbackItem[];
  messages?: { role: 'user' | 'assistant'; at?: string; text: string }[];
}

export interface VerifyFeedbackItem {
  packetId: string;
  caseId: string;
  category: VerifyFailureCategory | null;
  summary: string;
  assertionIds: string[];
  status: string;
  createdAt: string;
}

export interface TaskFixRound {
  id: string;
  at: string;
  caseId: string;
  caseTitle: string;
  packetId?: string;
  reason: string;
  instructions: string;
  suspectedFiles?: string[];
  patchCommit?: string;
  retestRunId?: string;
  status: 'open' | 'running' | 'patched' | 'retesting' | 'verified' | 'failed' | 'fixed' | string;
}

export interface KanbanCard {
  id: string;
  changeId?: string;
  parentReqId?: string;
  parentCardId?: string | null;
  childCardIds?: string[];
  repoId: string;
  targetRepoIds?: string[];
  targetRepoNames?: string[];
  repoWorktrees?: { repoId: string; repoName: string; worktreePath: string; branch: string }[];
  title: string;
  column: 'to_spec' | 'to_tdd' | 'in_dev' | 'in_progress' | 'to_review' | 'to_test' | 'done' | string;
  signal: 'green' | 'amber' | 'red' | 'gray' | string;
  layer?: string;
  dependsOn?: string[];
  sharedContract?: string;
  changedFiles?: string[];
  branch?: string;
  worktreePath?: string;
  parentTicketId?: string;
  integrationBranch?: string;
  integrationWorktreePath?: string;
  integrationBuilt?: boolean;
  integrationBuiltAt?: string;
  scope?: { allowPaths?: string[]; forbidPaths?: string[] };
  specDoc?: string;
  unitTests?: { name: string; passed: boolean; ms?: number; detail?: string }[];
  logs?: { at: string; step: string; engine?: string; text: string }[];
  comments?: { id: string; file?: string; line?: number; text: string; at: string }[];
  fixRounds?: TaskFixRound[];
  worktreeBuilt?: boolean;
  worktreeBuiltAt?: string;
  archived?: boolean;
  archivedAt?: string;
  lastStageSummary?: {
    stage: string;
    stageLabel?: string;
    pct: number;
    elapsedSec?: number;
    summary: string;
    milestones?: TaskStageMilestone[];
    updatedAt?: string;
  };
  blueprintVersion?: number;
  autonomyState?: 'idle' | 'running' | 'paused' | 'blocked' | 'ready';
  phase?: 'spec' | 'tdd' | 'dev' | 'sensors' | 'review' | 'smoke' | 'triage' | string;
  loopCount?: number;
  errorFingerprints?: Record<string, number>;
  steeringQueue?: { id: string; text: string; createdAt: string; status: 'queued' | 'applied' }[];
  triageDecision?: { category: 'env' | 'test' | 'code' | 'requirement' | string; reason: string; fingerprint: string; action: string } | null;
  featureIds?: string[];
  runId?: string;
  evidenceRef?: string;
  lastHeartbeatAt?: string;
}

export interface TaskStageMilestone {
  at: string;
  phase?: string;
  pct: number;
  text: string;
}

export interface TaskLiveProgress {
  taskId: string;
  stage: string;
  pct: number;
  phase: string;
  summary: string;
  elapsedSec: number;
  active: boolean;
  updatedAt: string;
  steps: TaskStageMilestone[];
}

export interface AutoCommEvent {
  id: string;
  at: string;
  from: string;
  to: string;
  tone: 'warm' | 'ink' | 'refute' | string;
  taskId: string;
  stage: string;
  text: string;
}

export interface VerifySurface {
  id: string;
  sandboxSurfaceId?: string;
  kind: 'admin' | 'frontend' | 'sandbox' | 'web' | 'api_cli' | 'native_app' | string;
  surfaceKey?: 'admin' | 'mall' | 'store' | 'supplier' | string;
  sourceMode?: 'local_worktree' | 'remote' | 'sandbox' | string;
  linkedTaskId?: string;
  label: string;
  sub?: string;
  badge?: string;
  device: 'desktop' | 'mobile';
  url: string;
  externalUrl?: string;
  port?: number | null;
  healthPath?: string;
  checks?: { id: string; label: string; argv: string[] }[];
  routes?: { prefix: string; service?: string; port: number }[];
  repoName?: string;
  apiPrefix?: string;
  custom?: boolean;
}

export type VerifyCaseStatus = 'pending' | 'passed' | 'warning' | 'blocker';

export interface VerifyTriage {
  route: 'fix_dev' | 'regrill_plan' | 'stay_verify' | string;
  reason: string;
  fixInstructions: string;
  followUpQuestion?: any;
  handled?: boolean;
  handledAt?: string;
}

export interface VerifyDecisionStep {
  status: 'pass' | 'issue' | 'skipped' | string;
  verdict: string;
}

export interface VerifyDecisionChain {
  step1Plan: VerifyDecisionStep;
  step2Env: VerifyDecisionStep;
  step3Code: VerifyDecisionStep;
  action: 'fix_plan' | 'fix_env' | 'bounce_subtask' | 'new_spec' | string;
  targetTaskId?: string;
}

export type VerifyFailureCategory =
  | 'business_bug'
  | 'auth_expired'
  | 'env_jitter'
  | 'empty_data'
  | 'selector_drift'
  | 'spec_ambiguity'
  | 'code_bug'
  | 'env_issue'
  | 'test_issue';

export interface VerifyStep {
  id: string;
  label: string;
  op: 'goto' | 'click' | 'fill' | 'select' | 'check' | 'wait' | 'reload' | 'press_key' | 'assert';
  effect: 'read' | 'write';
  target?: {
    eid?: string;
    role?: string;
    name?: string;
    ariaLabel?: string;
    placeholder?: string;
    text?: string;
    css?: string;
    testId?: string;
    scope?: 'page' | 'activeDialog';
  };
  value?: string;
  valueRef?: string;
  route?: string;
  timeoutMs?: number;
  assertionIds: string[];
}

export interface VerifyAssertion {
  id: string;
  kind: 'url' | 'dom' | 'text' | 'number' | 'network' | 'console' | 'layout' | 'persistence';
  stepId?: string;
  label: string;
  target?: Record<string, unknown> | string;
  field?: string;
  operator: string;
  expected: unknown;
  required?: boolean;
  timeoutMs?: number;
}

export interface VerifyPlan {
  version: 1;
  caseId: string;
  revision: number;
  changeId?: string | null;
  surfaceId: string;
  targetRoute: string;
  steps: VerifyStep[];
  assertions: VerifyAssertion[];
  requiresSample: boolean;
  requiresPersistence: boolean;
  planHash: string;
}

export interface AssertionResult {
  assertionId: string;
  kind: string;
  stepId: string | null;
  label: string;
  required: boolean;
  passed: boolean;
  expected: unknown;
  actual: unknown;
  detail: string;
}

export interface VerifyDiagnosis {
  category: VerifyFailureCategory | null | string;
  categoryLabel: string;
  confidence?: number;
  ruleIds?: string[];
  evidenceIds?: string[];
  reasonCode?: string;
  reproducible?: boolean;
  summary: string;
  envFindings: string[];
  codeFindings: string[];
  suspectedFiles: string[];
  canAutoFix: boolean;
  fixPlan: string;
  decisionChain?: VerifyDecisionChain;
  packetId?: string;
  generatedAt?: string;
}

export interface VerifyStepTrace {
  idx: number;
  label: string;
  action: string;
  thought?: string;
  surfaceLabel?: string;
  savedVars?: Record<string, string>;
  targetRoute?: string;
  selector?: string;
  inputValue?: string;
  targetRect?: { x: number; y: number; w: number; h: number } | null;
  apiSummary?: string;
  status: VerifyCaseStatus;
  detail: string;
  observation?: string;
  ms: number;
  at: string;
  planStepId?: string;
}

export interface FlowPlanStep {
  id: string;
  label: string;
  action: string;
  selectorHint?: string;
  inputValue?: string;
  assertion: string;
}

export interface FlowDraft {
  title: string;
  goal: string;
  surfaceId: string;
  targetRoute: string;
  planSteps: FlowPlanStep[];
  expected: string;
}

export interface TestFlowSession {
  sessionId: string;
  projectId: string;
  skillId?: string;
  changeId?: string;
  surfaceId?: string;
  revision: number;
  messages: { id: string; role: 'user' | 'assistant'; text: string; at: string }[];
  draft: FlowDraft | null;
  lastTrial?: {
    trialId: string;
    draftCaseId: string;
    revision: number;
    status: string;
    stale?: boolean;
    startedAt?: string;
    finishedAt?: string | null;
    summary?: string;
    trace?: VerifyStepTrace[];
    draftCase?: VerifyTestCase;
  } | null;
  savedCaseId?: string | null;
}

export interface VerifyPlanAction {
  action: 'layout_check' | 'type' | 'select' | 'click' | 'assert' | string;
  label: string;
  selectorHint?: string;
  inputValue?: string;
}

export interface VerifyTestCase {
  id: string;
  changeId?: string;
  changeTitle?: string;
  title: string;
  goal?: string;
  involvedSurfaceIds?: string[];
  surfaceId: string;
  surfaceLabel: string;
  targetRoute?: string;
  targetTitle?: string;
  method: string;
  severityOnFail: 'blocker' | 'warning';
  steps: string[];
  planSteps?: FlowPlanStep[];
  executionPlan?: VerifyPlanAction[];
  expected: string;
  checkPath?: string;
  status: VerifyCaseStatus;
  source: 'requirement' | 'recording' | 'derived' | 'skill_authored' | string;
  isDraft?: boolean;
  trialId?: string;
  verifiedTrajectory?: VerifyStepTrace[];
  authoredFrom?: { sessionId: string; revision: number; trialId: string; skillId?: string };
  parentCaseId?: string | null;
  recordingUrl?: string;
  resultNote?: string;
  aiThought?: string;
  verifyPlan?: VerifyPlan;
  assertionResults?: AssertionResult[];
  evidencePacketId?: string;
  triage?: VerifyTriage | null;
  diagnosis?: VerifyDiagnosis;
  lastRunAt?: string;
  createdAt?: string;
  archived?: boolean;
  archivedAt?: string;
  trace?: VerifyStepTrace[];
}

export interface CodeGraphNode {
  id: string;
  label: string;
  symbol: string;
  repoId: string;
  repoName: string;
  layer: string;
  file: string;
  kind: 'page' | 'component' | 'api' | 'controller' | 'feign' | 'service' | 'module' | string;
  lines: number;
  imports: string[];
  exports: string[];
  apiPaths: string[];
  routes: string[];
  feignTargets: string[];
  inDegree: number;
  outDegree: number;
}

export interface CodeGraphEdge {
  id: string;
  from: string;
  to: string;
  kind: 'import' | 'api-call' | 'feign' | 'route' | string;
  label: string;
}

export interface CodeGraphData {
  repoId: string;
  scopeLabel: string;
  generatedAt: string;
  stats: { nodeCount: number; edgeCount: number; repoCount: number; kindCounts: Record<string, number> };
  nodes: CodeGraphNode[];
  edges: CodeGraphEdge[];
}

export interface GitDiagramVideoScene {
  idx: number;
  code: string;
  title: string;
  subtitle?: string;
  bullets?: string[];
  narration: string;
}

export interface GitDiagramVideo {
  repoId: string;
  engine: string;
  generatedAt: string;
  videoUrl: string;
  renderError?: string;
  scenes: GitDiagramVideoScene[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  initMode: string;
  repoCount: number;
  changeCount: number;
  taskCount: number;
  updatedAt?: string;
}

export interface CopilotTurn {
  role: 'user' | 'assistant';
  at: string;
  mode?: 'inspect' | 'fix';
  text: string;
  engine?: string;
  cwd?: string;
  canFix?: boolean;
  modifiedFiles?: string[];
}

export interface CopilotProgress {
  active: boolean;
  phase: string;
  pct: number;
  summary: string;
  elapsedSec?: number;
  updatedAt?: string;
  steps: { at: string; pct: number; text: string }[];
}

export interface ProjectBundle {
  id: string;
  name: string;
  initMode: string;
  repos: RepoItem[];
  archifyMap: Record<string, any>;
  wiki?: { engine?: string; updatedAt?: string; pages: WikiPage[] };
  graph?: { nodes: GraphNode[]; edges: GraphEdge[]; consultations?: any[] };
  changes?: ChangeOrder[];
  kanban?: { columns: string[]; cards: KanbanCard[] };
  verify?: { scenarios?: any[]; runs?: any[]; isolatedSchema?: string };
  verifySurfaces?: VerifySurface[];
  verifyCases?: VerifyTestCase[];
  autoComms?: AutoCommEvent[];
  copilotHistory?: CopilotTurn[];
}

export interface HealthModelItem {
  id: string;
  provider: string;
  providerLabel?: string;
  model: string;
  selected?: boolean;
}

export interface HealthInfo {
  ok?: boolean;
  port?: number;
  magpie?: { online: boolean; gateway?: string };
  dsh?: { available: boolean; app?: string };
  pglite?: { available: boolean; version?: string };
  openwiki?: { installed: boolean; version?: string };
  archify?: { installed: boolean; version?: string };
  gitdiagram?: { installed: boolean; videoReady?: boolean };
  models?: HealthModelItem[];
  activeModel?: string;
  budget?: {
    spentCny: number | null;
    budgetCny: number;
    usageKnown?: boolean;
    unknownCalls?: number;
    calls?: number;
    exhausted?: boolean;
  };
}

export interface LiveTrafficItem {
  id: string;
  at: string;
  surface: string;
  method: string;
  path: string;
  status: number;
  ms: number;
  preview: string;
  reqBodyPreview?: string;
  respBodyPreview?: string;
}

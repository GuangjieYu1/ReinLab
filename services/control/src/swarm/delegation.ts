import { randomUUID } from "node:crypto";
import type pg from "pg";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import { contractRequestHash, planFromContract, validateSwarmContract } from "./contract";
import { enqueueAction } from "./driver";
import { computeProjection } from "./coverage";

type SwarmContract = ReturnType<typeof validateSwarmContract>;

/**
 * 跨台委托（契约 §6）。首个源台选**探索台**（`exploration`）：
 * 它在本仓已经有完整的档案与活动流（旅拍路线、看过的材料），
 * 「探索时冒出一个要查清的问题 → 交给群研」是最自然的一条路；
 * 精读在本仓是 `bench='research'` 的 reading 档案，跨台委托不适用。
 */
export type DelegationRow = {
  id: string;
  from_bench: string;
  from_dossier: string;
  to_bench: string;
  to_dossier: string | null;
  to_run: string | null;
  request: Record<string, unknown>;
  state: string;
  result_version: number;
  adopted: boolean;
  decided_at: Date | null;
  created_at: Date;
  request_key?: string | null;
  request_hash?: string | null;
};

type DelegationJoinedRow = DelegationRow & {
  result_ref?: unknown;
  run_state?: unknown;
  driver_version?: unknown;
};

export type DelegationView = {
  id: string;
  state: "awaiting_confirm" | "running" | "done";
  fromBench: string;
  fromDossierId: string;
  toBench: string;
  researchDossierId: string | null;
  runId: string | null;
  resultVersion: number;
  adopted: boolean;
  result?: Record<string, unknown> | null;
  request: Record<string, unknown>;
  createdAt: string;
  /** 真实运行状态（部分/失败/取消不折叠成 done）。 */
  runState?: string;
  /** 驱动版本（旧 run 为 0）。 */
  driverVersion?: number;
  cursor?: number;
  lanes?: import("@reinlab/contracts").Lane[];
  gapMatrix?: import("@reinlab/contracts").GapMatrix | null;
  targetsExamined?: number;
  targetsMet?: number;
  targetsTotal?: number;
  resultRef?: { researchDossierId: string; runId: string; version: number } | null;
  contractResult?: import("@reinlab/contracts").ContractResult | null;
  archiveState?: "pending" | "published" | "failed";
};

const parseResult = (raw: unknown): Record<string, unknown> | null => {
  if (!raw) return null;
  if (typeof raw === "object") return raw as Record<string, unknown>;
  try { return JSON.parse(String(raw)) as Record<string, unknown>; } catch { return null; }
};

/** 把委托里的 question / background / expected / constraints 合成发给群研负责人的完整任务。 */
export function composeDelegationPrompt(
  request: {
    question?: unknown;
    background?: unknown;
    expected?: unknown;
    constraints?: unknown;
    contract?: unknown;
    contractVersion?: unknown;
  },
  fromBench?: string,
): string {
  const parts = [String(request.question ?? "").trim()];
  const bg = typeof request.background === "string" ? request.background.trim() : "";
  const exp = typeof request.expected === "string" ? request.expected.trim() : "";
  const con = typeof request.constraints === "string" ? request.constraints.trim() : "";
  if (bg) parts.push(`【来源背景】\n${bg}`);
  if (exp) parts.push(`【期望产出】\n${exp}`);
  if (con) parts.push(`【约束】\n${con}`);
  const hasContract =
    request.contract !== undefined &&
    request.contract !== null &&
    typeof request.contract === "object";
  if (hasContract) {
    parts.push(`【研究契约】\n${JSON.stringify(request.contract)}`);
    return parts.filter(Boolean).join("\n\n");
  }
  if (fromBench === "exploration" && Number(request.contractVersion ?? 0) < 2) {
    parts.push(
      [
        "【探索台轻量 3 路群研工作要求（目标 6–10 分钟收尾）】",
        "1. 拍摄需求、日期、模特与器材已在探索台确认完毕，严禁再向用户追问澄清，请立刻提交结构化研究计划并启动最多 3 路并行检索（不要铺成 5–6 人重型团队）：",
        "   - 路 A（官方规则与国内气象）：查目标地点的最新官方门票/淡旺季调价/游客入口变化/公交停运/喷泉停演与灯光秀时刻/三脚架与商拍规定，并交叉核验国内官方气象台（中央气象台 nmc.cn 或中国天气网 weather.com.cn）在目标拍摄日是否存在降雪、大风、降温预警（不要只看海外模式）。",
        "   - 路 B（小红书线索 + Agent 友好平台实拍图）：参考小红书/攻略摘要挖掘高出片机位、站位诀窍与季节防穿帮点（围绕已有模特身材风格与现有机身镜头，焦段不够时给裁切或前移站位方案），并为每个机位优先从对 Agent 友好的公开站（马蜂窝、携程攻略、图虫、知乎、Flickr、文旅官网、Wikimedia Commons）附带可直抓的实景图或攻略原页链接；小红书等需登录/反爬页面只吸收机位经验不硬抓图，绝不编造 URL（落图时后端还会自动补齐高德 POI 实景图与 Flickr 摄影图）。",
        "   - 路 C（地理坐标与光影几何）：核实每个机位的精确坐标（标明 WGS84 或 GCJ-02）、相机朝向、拍摄当日太阳方位角/高度角、山体/建筑遮挡与迎风背风分析。",
        "2. 节奏控制：1–2 轮内集齐关键事实即可收尾出稿；每条结论区分【官方来源】【平台公示】【网友经验】，未查到的规定（如商拍/三脚架明文、当日临时闭园）如实写进「未查到」清单，绝不编造。",
      ].join("\n"),
    );
  }
  return parts.filter(Boolean).join("\n\n");
}

const TERMINAL_RUN_STATES = new Set(["done", "partial", "unresolved", "cancelled", "failed"]);
const TERMINAL_DELEGATION_STATES = new Set(["done", "failed", "cancelled"]);

const view = (row: DelegationJoinedRow): DelegationView => {
  const runState =
    row.run_state === null || row.run_state === undefined ? null : String(row.run_state);
  const runTerminal = runState !== null && TERMINAL_RUN_STATES.has(runState);
  const resultVersion = Number(row.result_version ?? 0);
  let state: DelegationView["state"];
  if (row.state === "awaiting_confirm") state = "awaiting_confirm";
  else if (row.state === "running") state = runTerminal ? "done" : "running";
  else if (TERMINAL_DELEGATION_STATES.has(String(row.state))) state = "done";
  else state = resultVersion > 0 && (!row.to_run || runTerminal) ? "done" : "running";
  const rawDriverVersion = row.driver_version;
  const driverVersion =
    rawDriverVersion === null ||
    rawDriverVersion === undefined ||
    !Number.isFinite(Number(rawDriverVersion))
      ? undefined
      : Number(rawDriverVersion);
  return {
    id: String(row.id),
    state,
    fromBench: String(row.from_bench),
    fromDossierId: String(row.from_dossier),
    toBench: String(row.to_bench),
    researchDossierId: row.to_dossier ? String(row.to_dossier) : null,
    runId: row.to_run ? String(row.to_run) : null,
    resultVersion,
    adopted: Boolean(row.adopted),
    result: parseResult(row.result_ref),
    request: (row.request ?? {}) as Record<string, unknown>,
    createdAt: new Date(row.created_at).toISOString(),
    ...(runState !== null ? { runState } : {}),
    ...(driverVersion !== undefined ? { driverVersion } : {}),
  };
};

const viewOf = async (
  client: pg.PoolClient,
  account: string,
  row: DelegationJoinedRow,
): Promise<DelegationView> => {
  const base = view(row);
  if (!row.to_run) return base;
  const runId = String(row.to_run);
  const runRow = (
    await client.query(
      `select state, phase, round, plan_version, driver_version, contract,
              barrier_crossed_at
         from swarm_run where account_id=$1 and run_id=$2`,
      [account, runId],
    )
  ).rows[0] as Record<string, any> | undefined;
  if (!runRow) return base;
  const rawContract = runRow.contract;
  const contract =
    typeof rawContract === "string"
      ? (() => {
          try {
            return JSON.parse(rawContract);
          } catch {
            return null;
          }
        })()
      : rawContract;
  const v2 = Number(runRow.driver_version ?? 0) >= 2 && Number(contract?.version) === 2;
  const deliveryRows = (
    await client.query(
      `select version, archive_state, contract_result, frozen
         from swarm_delivery where account_id=$1 and run_id=$2
        order by version desc limit 5`,
      [account, runId],
    )
  ).rows as Array<Record<string, any>>;
  const published = deliveryRows.find((entry) => entry.archive_state === "published") ?? null;
  const latestDelivery = deliveryRows[0] ?? null;
  const archiveState = latestDelivery
    ? (String(latestDelivery.archive_state) as "pending" | "published" | "failed")
    : undefined;
  if (!v2) {
    return {
      ...base,
      ...(archiveState ? { archiveState } : {}),
    };
  }
  const cursor = Number(
    (
      await client.query(
        "select coalesce(max(seq),0)::bigint seq from swarm_event where account_id=$1 and run_id=$2",
        [account, runId],
      )
    ).rows[0]?.seq ?? 0,
  );
  const projection = await computeProjection(client, {
    account,
    runId,
    planVersion: Number(runRow.plan_version ?? 1),
    round: Number(runRow.round ?? 0),
    seq: cursor,
  });
  const parseMaybe = (value: unknown): any => {
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    }
    return value ?? null;
  };
  const contractResult = published?.contract_result
    ? (parseMaybe(published.contract_result) as import("@reinlab/contracts").ContractResult)
    : null;
  let resultRef: DelegationView["resultRef"] = null;
  if (published) {
    const parsed = parseMaybe(row.result_ref);
    if (parsed && typeof parsed === "object" && "version" in parsed && "researchDossierId" in parsed)
      resultRef = {
        researchDossierId: String((parsed as any).researchDossierId ?? row.to_dossier ?? ""),
        runId: String((parsed as any).runId ?? runId),
        version: Number((parsed as any).version ?? published.version),
      };
    else
      resultRef = {
        researchDossierId: String(row.to_dossier ?? ""),
        runId,
        version: Number(published.version),
      };
  }
  return {
    ...base,
    result: published ? parseResult(row.result_ref) : null,
    resultRef,
    contractResult,
    cursor,
    lanes: projection.lanes,
    gapMatrix: projection.gapMatrix,
    targetsExamined: projection.gapMatrix.targetsExamined,
    targetsMet: projection.gapMatrix.targetsMet,
    targetsTotal: projection.gapMatrix.targetsTotal,
    ...(archiveState ? { archiveState } : {}),
  };
};


export type CreateDelegationInput = {
  fromBench: string;
  fromDossierId: string;
  question?: string;
  background?: string;
  materials?: { ref: string; version?: string }[];
  expected?: string;
  constraints?: string;
  /** v2 契约（可选）；给了就按契约校验、幂等哈希和真实授权预算写入。 */
  contract?: unknown;
};

type PreparedDelegation = {
  contract?: SwarmContract;
  request: Record<string, unknown>;
  requestKey: string;
  requestHash: string;
  budgetCny: number;
  question: string;
};

const prepareDelegationInput = (
  input: CreateDelegationInput,
  idempotencyKey: string,
): PreparedDelegation => {
  const requestKey = String(idempotencyKey ?? "");
  let contract: SwarmContract | undefined;
  if (input.contract !== undefined) contract = validateSwarmContract(input.contract);
  const question = String(contract ? contract.question : (input.question ?? ""));
  const request: Record<string, unknown> = contract
    ? {
        question: contract.question,
        background: input.background ?? null,
        materials: contract.materials ?? input.materials ?? [],
        expected: input.expected ?? null,
        constraints: input.constraints ?? null,
        mode: "swarm",
        idempotencyKey: requestKey,
        contractVersion: 2,
        contract,
      }
    : {
        question: input.question ?? null,
        background: input.background ?? null,
        materials: input.materials ?? [],
        expected: input.expected ?? null,
        constraints: input.constraints ?? null,
        mode: "swarm",
        idempotencyKey: requestKey,
      };
  let hashPayload: unknown;
  if (contract) hashPayload = contract;
  else {
    const { idempotencyKey: _key, ...payload } = request;
    hashPayload = payload;
  }
  return {
    ...(contract ? { contract } : {}),
    request,
    requestKey,
    requestHash: contractRequestHash(hashPayload),
    budgetCny: contract ? contract.budget.maxCny : 8,
    question,
  };
};

const DELEGATION_JOIN_SELECT = `select d.*, r.state as run_state, r.driver_version as driver_version
  from delegation d
  left join swarm_run r on r.account_id=d.account_id and r.run_id=d.to_run`;

const findExistingDelegation = async (
  client: pg.PoolClient,
  account: string,
  fromDossierId: string,
  requestKey: string,
): Promise<DelegationJoinedRow | undefined> => {
  const modern = (
    await client.query(
      `${DELEGATION_JOIN_SELECT}
        where d.account_id=$1 and d.from_dossier=$2 and d.request_key=$3
        order by d.created_at desc limit 1`,
      [account, fromDossierId, requestKey],
    )
  ).rows[0] as DelegationJoinedRow | undefined;
  if (modern) return modern;
  // 迁移前旧行没有 request_key，继续按旧键读取（避免重复建档）。
  return (
    await client.query(
      `${DELEGATION_JOIN_SELECT}
        where d.account_id=$1 and d.from_dossier=$2 and d.request_key is null
          and d.request->>'idempotencyKey'=$3
        order by d.created_at desc limit 1`,
      [account, fromDossierId, requestKey],
    )
  ).rows[0] as DelegationJoinedRow | undefined;
};

const assertRequestHash = (existing: DelegationJoinedRow, requestHash: string) => {
  if (existing.request_hash && existing.request_hash !== requestHash)
    throw new ApiFailure(
      "IDEMPOTENCY_CONFLICT",
      409,
      "同一个 Idempotency-Key 已经用于不同的委托内容，请换一个新键。",
    );
};

const ensureDelegationRow = async (
  client: pg.PoolClient,
  account: string,
  input: CreateDelegationInput,
  prepared: PreparedDelegation,
): Promise<DelegationJoinedRow> => {
  // Idempotency-Key 在账户内唯一：不同源档案复用同一个键也是冲突，直接 409。
  if (prepared.requestKey) {
    const other = (
      await client.query(
        `${DELEGATION_JOIN_SELECT}
          where d.account_id=$1 and d.request_key=$2
          order by d.created_at desc limit 1`,
        [account, prepared.requestKey],
      )
    ).rows[0] as DelegationJoinedRow | undefined;
    if (other) {
      if (String(other.from_dossier) !== String(input.fromDossierId))
        throw new ApiFailure(
          "IDEMPOTENCY_CONFLICT",
          409,
          "同一个 Idempotency-Key 已经用于另一份源档案上的委托，请换一个新键。",
        );
      assertRequestHash(other, prepared.requestHash);
      return other;
    }
  }
  const existing = await findExistingDelegation(
    client,
    account,
    input.fromDossierId,
    prepared.requestKey,
  );
  if (existing) {
    assertRequestHash(existing, prepared.requestHash);
    return existing;
  }
  const source = (
    await client.query(
      "select id, bench from dossier where account_id=$1 and id=$2",
      [account, input.fromDossierId],
    )
  ).rows[0];
  if (!source) throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份源档案。");
  if (String(source.bench) !== input.fromBench)
    throw new ApiFailure("DELEGATION_BENCH_MISMATCH", 400, "源档案和源台对不上。");
  const id = randomUUID();
  const inserted = (
    await client.query(
      `insert into delegation(id,account_id,from_dossier,from_bench,to_bench,request,budget_cny,state,request_key,request_hash)
       values($1,$2,$3,$4,'research',$5,$6,'awaiting_confirm',$7,$8)
       on conflict (account_id, from_dossier, request_key) where request_key is not null do nothing
       returning id`,
      [
        id,
        account,
        input.fromDossierId,
        input.fromBench,
        JSON.stringify(prepared.request),
        prepared.budgetCny,
        prepared.requestKey,
        prepared.requestHash,
      ],
    )
  ).rows[0] as { id?: string } | undefined;
  if (!inserted?.id) {
    const raced = await findExistingDelegation(
      client,
      account,
      input.fromDossierId,
      prepared.requestKey,
    );
    if (!raced) {
      throw new ApiFailure(
        "IDEMPOTENCY_CONFLICT",
        409,
        "同一个 Idempotency-Key 的委托正在并发创建，请重试。",
      );
    }
    assertRequestHash(raced, prepared.requestHash);
    return raced;
  }
  const row = (
    await client.query(`${DELEGATION_JOIN_SELECT} where d.account_id=$1 and d.id=$2`, [
      account,
      inserted.id,
    ])
  ).rows[0] as DelegationJoinedRow | undefined;
  if (!row) throw new ApiFailure("DELEGATION_NOT_FOUND", 404, "找不到这份委托。");
  return row;
};

export async function createDelegation(
  db: Database,
  account: string,
  input: CreateDelegationInput,
  idempotencyKey: string,
): Promise<DelegationView> {
  // 契约在事务外先校验：非法直接 422，不碰库。
  const prepared = prepareDelegationInput(input, idempotencyKey);
  return db.withAccount(account, async (client) => {
    const row = await ensureDelegationRow(client, account, input, prepared);
    return viewOf(client, account, row);
  });
}

export async function listDelegations(
  db: Database,
  account: string,
  fromDossierId: string,
): Promise<DelegationView[]> {
  return db.withAccount(account, async (client) => {
    const { rows } = await client.query(
      `${DELEGATION_JOIN_SELECT}
        where d.account_id=$1 and d.from_dossier=$2
        order by d.created_at desc limit 20`,
      [account, fromDossierId],
    );
    const views: DelegationView[] = [];
    for (const row of rows as DelegationJoinedRow[])
      views.push(await viewOf(client, account, row));
    return views;
  });
}

export async function getDelegation(
  db: Database,
  account: string,
  id: string,
): Promise<DelegationView> {
  return db.withAccount(account, async (client) => {
    const row = (
      await client.query(`${DELEGATION_JOIN_SELECT} where d.account_id=$1 and d.id=$2`, [
        account,
        id,
      ])
    ).rows[0] as DelegationJoinedRow | undefined;
    if (!row) throw new ApiFailure("DELEGATION_NOT_FOUND", 404, "找不到这份委托。");
    return viewOf(client, account, row);
  });
}

export type DispatchRunInput = {
  dossierId: string;
  question: string;
  prompt: string;
  delegationId: string;
  fromBench: string;
  fromDossierId: string;
  budgetCny: number;
  request: Record<string, unknown>;
  contract?: SwarmContract;
  /** 新委托必须开全新 run：撞活跃 run 时 409 CASE_BUSY。 */
  requireFresh?: boolean;
  blueprintRoutes?: import("@reinlab/contracts").SwarmRoutePlan[];
};

export type DispatchDelegationResult = {
  delegationId: string;
  researchDossierId: string;
  runId: string;
  state: "running";
  question: string;
  prompt: string;
  request: Record<string, unknown>;
  contract?: SwarmContract;
  reused: boolean;
};

export type DispatchDelegationCallbacks = {
  createDossier?: (
    client: pg.PoolClient,
    account: string,
    input: { bench: string; kind?: string; title: string; intent: string },
  ) => Promise<{ id: string }>;
  createRun?: (
    client: pg.PoolClient,
    account: string,
    input: DispatchRunInput,
  ) => Promise<{ runId?: string; id?: string } | string>;
  /** 事务提交后的外部启动（沿用旧 confirmDelegation 的位置参数约定）。 */
  start?: (
    researchDossierId: string,
    question: string,
    info: DispatchDelegationResult,
  ) => Promise<unknown>;
  /** 事务提交后的唤醒（驱动/后台任务）。 */
  wake?: (info: DispatchDelegationResult) => Promise<unknown>;
  onCommitted?: (info: DispatchDelegationResult) => Promise<unknown>;
};

export type DispatchDelegationInput = CreateDelegationInput & {
  id?: string;
  delegationId?: string;
  idempotencyKey?: string;
  requestKey?: string;
  key?: string;
};

const normalizeCreatedId = (value: unknown, preferredKey: string): string => {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    for (const key of [preferredKey, "id", "runId"]) {
      if (typeof rec[key] === "string" && rec[key]) return rec[key] as string;
    }
  }
  return "";
};

/** 兜底建 run + swarm_run + 初始 run 事件（没有单独注入 createRun 回调时使用）。 */
const insertRunRowInTx = async (
  client: pg.PoolClient,
  account: string,
  input: DispatchRunInput,
): Promise<string> => {
  if (input.requireFresh) await client.query("savepoint delegation_fresh_run");
  try {
  const runId = randomUUID();
  const contract = input.contract;
  const autonomous =
    !!contract && (contract.interactionPolicy ?? "autonomous") !== "confirm_plan";
  const budgetCny =
    contract?.budget.maxCny ??
    (Number(input.budgetCny) > 0 ? Number(input.budgetCny) : 8);
  const delegationRef = {
    id: input.delegationId,
    fromBench: input.fromBench,
    fromDossierId: input.fromDossierId,
  };
  await client.query(
    `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
     values($1,$2,$3,'bench-swarm','swarm',$4,'queued',$5,$6)`,
    [
      runId,
      account,
      input.dossierId,
      randomUUID(),
      budgetCny,
      JSON.stringify({ query: input.question }),
    ],
  );
  const rounds = contract?.budget.rounds ?? 4;
  const minutes = contract?.budget.minutes ?? 30;
  if (contract) {
    const crossNow =
      autonomous && (contract.mode === "audit" || contract.mode === "supplement");
    const state = autonomous ? "running" : "clarifying";
    const planVersion = autonomous ? 1 : 0;
    const now = new Date();
    await client.query(
      `insert into swarm_run(account_id,run_id,dossier_id,question,state,phase,round,plan_version,
         limit_rounds,limit_minutes,state_reason,contract,contract_revision,driver_version,
         barrier_crossed_at,started_at,active_since)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,2,$13,$14,$15)`,
      [
        account,
        runId,
        input.dossierId,
        input.question,
        state,
        crossNow ? "cross" : "independent",
        autonomous ? 1 : 0,
        planVersion,
        rounds,
        minutes,
        autonomous ? null : "等你确认计划",
        JSON.stringify(contract),
        crossNow ? now : null,
        autonomous ? now : null,
        autonomous ? now : null,
      ],
    );
    if (autonomous) {
      const generated = planFromContract(contract, input.blueprintRoutes);
      const document = {
        ...generated,
        version: 1,
        needsConfirm: false,
      };
      await client.query(
        `insert into swarm_plan(account_id,run_id,version,document,needs_confirm,confirmed_at)
         values($1,$2,1,$3,false,now())`,
        [account, runId, JSON.stringify(document)],
      );
      for (const route of document.routes)
        await client.query(
          `insert into swarm_approach(account_id,run_id,route_id,title,idea,approach_family,tags,state)
           values($1,$2,$3,$4,$5,$6,$7,'active')
           on conflict (account_id,run_id,route_id) do nothing`,
          [
            account,
            runId,
            route.id,
            route.title,
            route.idea,
            route.idea.slice(0, 40),
            JSON.stringify(route.targetId ? [route.targetId] : []),
          ],
        );
    }
  } else {
    await client.query(
      `insert into swarm_run(account_id,run_id,dossier_id,question,state,limit_rounds,limit_minutes,delegation)
       values($1,$2,$3,$4,'clarifying',$5,$6,$7)`,
      [
        account,
        runId,
        input.dossierId,
        input.question,
        rounds,
        minutes,
        JSON.stringify(delegationRef),
      ],
    );
  }
  const eventData = {
    id: runId,
    dossierId: input.dossierId,
    question: input.question,
    state: contract ? (autonomous ? "running" : "clarifying") : "clarifying",
    phase: "independent",
    round: contract && autonomous ? 1 : 0,
    planVersion: contract && autonomous ? 1 : 0,
    limits: { rounds, minutes },
    used: {
      rounds: 0,
      activeMs: 0,
      cost: { value: null, known: false },
      tokens: null,
    },
    members: { used: 0, max: 16 },
    delegation: delegationRef,
    startedAt: contract && autonomous ? new Date().toISOString() : null,
    endedAt: null,
  };
  await client.query(
    `insert into swarm_event(account_id,run_id,dossier_id,type,data,source)
     values($1,$2,$3,'run',$4,'control')`,
    [account, runId, input.dossierId, JSON.stringify(eventData)],
  );
  if (input.requireFresh) await client.query("release savepoint delegation_fresh_run");
  return runId;
  } catch (error) {
    if (
      input.requireFresh &&
      typeof (error as { code?: unknown } | null)?.code === "string" &&
      (error as { code: string }).code === "23505"
    ) {
      await client.query("rollback to savepoint delegation_fresh_run");
      const open = (
        await client.query(
          `select run_id from swarm_run
            where account_id=$1 and dossier_id=$2
              and state not in ('done','partial','unresolved','cancelled','failed')
            order by created_at desc, run_id desc limit 1`,
          [account, input.dossierId],
        )
      ).rows[0] as { run_id?: string } | undefined;
      throw new ApiFailure("CASE_BUSY", 409, "上一轮研究还没结束，请等它结束后重试。", {
        ...(open?.run_id ? { activeRunId: String(open.run_id) } : {}),
      });
    }
    throw error;
  }
};

/**
 * 单事务接单：锁 delegation 行，幂等复用或创建目标档案与 swarm_run，
 * 回写 to_dossier/to_run 并入队启动动作；提交后才回调外部启动/唤醒。
 * `idOrInput` 可传已有委托 id，也可传创建输入（同一事务内先建委托再接单）。
 */
export async function dispatchDelegation(
  db: Database,
  account: string,
  idOrInput: string | DispatchDelegationInput,
  callbacks: DispatchDelegationCallbacks,
): Promise<DispatchDelegationResult> {
  const inputObject = typeof idOrInput === "string" ? null : idOrInput;
  const explicitId =
    typeof idOrInput === "string" ? idOrInput : (inputObject?.id ?? inputObject?.delegationId);
  const createInput = inputObject && !explicitId ? inputObject : null;
  const createKey = createInput
    ? String(
        createInput.idempotencyKey ??
          createInput.requestKey ??
          createInput.key ??
          `dispatch:${randomUUID()}`,
      )
    : "";
  const prepared = createInput ? prepareDelegationInput(createInput, createKey) : null;

  const outcome = await db.withAccount(account, async (client) => {
    let locked: DelegationRow | undefined;
    if (createInput && prepared) {
      const saved = await ensureDelegationRow(client, account, createInput, prepared);
      locked = (
        await client.query(
          "select * from delegation where account_id=$1 and id=$2 for update",
          [account, saved.id],
        )
      ).rows[0] as DelegationRow | undefined;
    } else {
      locked = (
        await client.query(
          "select * from delegation where account_id=$1 and id=$2 for update",
          [account, explicitId],
        )
      ).rows[0] as DelegationRow | undefined;
    }
    if (!locked) throw new ApiFailure("DELEGATION_NOT_FOUND", 404, "找不到这份委托。");
    const delegationId = String(locked.id);
    const request = (locked.request ?? {}) as Record<string, unknown>;
    let contract: SwarmContract | undefined = prepared?.contract;
    if (contract === undefined) {
      const rawContract = (request as { contract?: unknown }).contract;
      if (rawContract !== undefined && rawContract !== null)
        contract = validateSwarmContract(rawContract);
    }
    const question = String(contract?.question ?? request.question ?? "");
    const fromBench = String(locked.from_bench);
    const fromDossierId = String(locked.from_dossier);
    const prompt = composeDelegationPrompt(request, fromBench);
    const alreadyBound = Boolean(locked.to_dossier && locked.to_run);

    const makeInfo = (researchDossierId: string, runId: string): DispatchDelegationResult => ({
      delegationId,
      researchDossierId,
      runId,
      state: "running",
      question,
      prompt,
      request,
      ...(contract ? { contract } : {}),
      reused: alreadyBound,
    });

    // 已绑定旧委托直接幂等返回原标识/原状态：不查忙、不建新 run、不再 start。
    if (alreadyBound) {
      return {
        info: makeInfo(String(locked.to_dossier), String(locked.to_run)),
        alreadyBound: true,
      };
    }

    const upstream = (
      await client.query(
        "select id, bench, title from dossier where account_id=$1 and id=$2",
        [account, fromDossierId],
      )
    ).rows[0] as { id?: string; bench?: string; title?: string } | undefined;
    if (!upstream?.id) throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份源档案。");
    if (String(upstream.bench) !== fromBench)
      throw new ApiFailure("DELEGATION_BENCH_MISMATCH", 400, "源档案和源台对不上。");
    const upstreamTitle = String(upstream.title ?? "");

    // 跨台委托按 (account, fromBench, fromDossier) 串行取或建唯一 aggregate 根案卷。
    await client.query(
      "select pg_advisory_xact_lock(hashtextextended($1 || ':' || $2 || ':research:' || $3, 0))",
      [account, fromBench, fromDossierId],
    );
    let root = (
      await client.query(
        `select c.dossier_id, d.deletion
           from research_case c
           join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
          where c.account_id=$1 and c.upstream_dossier_id=$2
            and c.canonical_id is null
            and c.case_kind='delegation_aggregate'
          for update of c`,
        [account, fromDossierId],
      )
    ).rows[0] as { dossier_id?: string; deletion?: string } | undefined;
    let researchDossierId: string;
    if (root?.dossier_id) {
      researchDossierId = String(root.dossier_id);
      if ((root.deletion ?? "none") !== "none")
        throw new ApiFailure("CASE_DELETED", 410, "关联研究案卷已删除，恢复原档后再重试。");
    } else {
      if (!callbacks.createDossier)
        throw new ApiFailure("INVALID_INPUT", 500, "缺少 createDossier 回调，无法创建目标研究档案。");
      const dossier = await callbacks.createDossier(client, account, {
        bench: "research",
        kind: "topic",
        title: `委托：${question.slice(0, 40) || "研究问题"}`,
        intent: question,
      });
      researchDossierId = normalizeCreatedId(dossier, "id");
      if (!researchDossierId) throw new Error("createDossier 未返回档案 id。");
      const updated = await client.query(
        `update research_case
            set case_kind='delegation_aggregate', upstream_bench=$3,
                upstream_dossier_id=$4, upstream_title=$5, updated_at=now()
          where account_id=$1 and dossier_id=$2
          returning dossier_id`,
        [account, researchDossierId, fromBench, fromDossierId, upstreamTitle],
      );
      if (!updated.rowCount) {
        await client.query(
          `insert into research_case(account_id,dossier_id,case_kind,upstream_bench,
             upstream_dossier_id,upstream_title) values($1,$2,'delegation_aggregate',$3,$4,$5)`,
          [account, researchDossierId, fromBench, fromDossierId, upstreamTitle],
        );
      }
      root = { dossier_id: researchDossierId, deletion: "none" };
    }

    // 根及未删别名下有活跃未终态 run：409 CASE_BUSY + activeRunId，整笔回滚。
    const active = (
      await client.query(
        `select sr.run_id
           from swarm_run sr
           join research_case c
             on c.account_id=sr.account_id and c.dossier_id=sr.dossier_id
          where sr.account_id=$1
            and (c.dossier_id=$2 or c.canonical_id=$2)
            and sr.state not in ('done','partial','unresolved','cancelled','failed')
          order by sr.created_at desc, sr.run_id desc
          limit 1`,
        [account, researchDossierId],
      )
    ).rows[0] as { run_id?: string } | undefined;
    if (active?.run_id)
      throw new ApiFailure("CASE_BUSY", 409, "上一轮研究还没结束，请等它结束后重试。", {
        activeRunId: String(active.run_id),
      });

    const rawBudget = (locked as DelegationRow & { budget_cny?: unknown }).budget_cny;
    const numericBudget = Number(rawBudget ?? prepared?.budgetCny ?? 8);
    const runInput: DispatchRunInput = {
      dossierId: researchDossierId,
      question,
      prompt,
      delegationId,
      fromBench,
      fromDossierId,
      budgetCny:
        Number.isFinite(numericBudget) && numericBudget > 0
          ? numericBudget
          : (contract?.budget.maxCny ?? 8),
      request,
      ...(contract ? { contract } : {}),
      requireFresh: true,
    };
    let runId: string;
    if (callbacks.createRun) {
      const created = await callbacks.createRun(client, account, runInput);
      runId = normalizeCreatedId(created, "runId");
      if (!runId) throw new Error("createRun 未返回 runId。");
    } else {
      runId = await insertRunRowInTx(client, account, runInput);
    }

    await client.query(
      `update delegation
          set to_dossier=coalesce(to_dossier,$3),
              to_run=coalesce(to_run,$4),
              state=case when state in ('done','failed','cancelled') then state else 'running' end
        where account_id=$1 and id=$2`,
      [account, delegationId, researchDossierId, runId],
    );

    // 委托接单只在这里入队一次统一的 start 动作；旧 run（driver_version=0）走提交后 start 回调。
    const driverRow = (
      await client.query(
        "select driver_version from swarm_run where account_id=$1 and run_id=$2",
        [account, runId],
      )
    ).rows[0] as { driver_version?: unknown } | undefined;
    if (Number(driverRow?.driver_version ?? 0) >= 2) {
      await enqueueAction(client, {
        account,
        runId,
        key: "start",
        kind: "start",
        payload: {
          delegationId,
          researchDossierId,
          question,
          // autonomous v2 由驱动按已登记计划生成开跑指令；其余保留合成任务正文。
          ...(contract && (contract.interactionPolicy ?? "autonomous") !== "confirm_plan"
            ? {}
            : { prompt }),
          fromBench,
          ...(contract ? { contract } : {}),
        },
      });
    }

    return { info: makeInfo(researchDossierId, runId), alreadyBound: false };
  });

  if (!outcome.alreadyBound) {
    if (callbacks.start)
      await callbacks.start(outcome.info.researchDossierId, outcome.info.question, outcome.info);
    if (callbacks.wake) await callbacks.wake(outcome.info);
    if (callbacks.onCommitted) await callbacks.onCommitted(outcome.info);
  }
  return outcome.info;
}

export async function confirmDelegation(
  db: Database,
  account: string,
  id: string,
  start: (
    researchDossierId: string,
    question: string,
    info?: DispatchDelegationResult,
    firstStart?: boolean,
  ) => Promise<{ runId: string }>,
  createDossier: (
    client: pg.PoolClient,
    account: string,
    input: { bench: string; kind?: string; title: string; intent: string },
  ) => Promise<{ id: string }>,
): Promise<{ researchDossierId: string; runId: string }> {
  const dispatched = await dispatchDelegation(db, account, id, {
    createDossier,
    start: async (researchDossierId, question, info) => {
      // 传给 start 的是变成群研任务正文的完整提示（背景/材料/约束），不是裸问题。
      const prompt = info?.prompt ?? question;
      let firstStart = true;
      if (info?.runId) {
        firstStart = await db.withAccount(account, async (client) => {
          const row = (
            await client.query(
              `select r.state, r.kickoff_at,
                      exists(
                        select 1 from dsh_turn t
                         where t.account_id=r.account_id and t.run_id=r.run_id
                      ) as has_turn
                 from swarm_run r
                where r.account_id=$1 and r.run_id=$2`,
              [account, info.runId],
            )
          ).rows[0] as
            | { state?: string; kickoff_at?: Date | string | null; has_turn?: boolean }
            | undefined;
          if (!row) return true;
          return (
            !row.has_turn &&
            !row.kickoff_at &&
            (row.state ?? "clarifying") === "clarifying"
          );
        });
      }
      await start(researchDossierId, prompt, info, firstStart);
    },
  });
  return { researchDossierId: dispatched.researchDossierId, runId: dispatched.runId };
}

/** 采用/不采用：只记一笔、挂引用，不改源档案内容。 */
export async function decideDelegation(
  db: Database,
  account: string,
  id: string,
  input: { decision: "adopt" | "dismiss"; resultVersion?: number },
  note: (client: pg.PoolClient, account: string, dossier: string, text: string) => Promise<void>,
): Promise<{ state: string; adopted: boolean }> {
  return db.withAccount(account, async (client) => {
    const row = (
      await client.query("select * from delegation where account_id=$1 and id=$2 for update", [
        account,
        id,
      ])
    ).rows[0] as DelegationRow | undefined;
    if (!row) throw new ApiFailure("DELEGATION_NOT_FOUND", 404, "找不到这份委托。");
    if (input.resultVersion && Number(input.resultVersion) !== Number(row.result_version))
      throw new ApiFailure(
        "DELEGATION_RESULT_STALE",
        409,
        `结果卡已经更新到第 ${row.result_version} 版，请刷新后再决定。`,
      );
    const adopted = input.decision === "adopt";
    /** 决定之后把结果卡关掉（B17③）：采用 = approved，不采用 = rejected。 */
    const closeCard = async () => {
      if (!row.to_run) return;
      await client.query(
        `update approval set state=$4, decided_at=coalesce(decided_at, now()), decided_scope='once'
          where account_id=$1 and run_id=$2 and kind='delegation_result'
            and effect_key = $3 and state='pending'`,
        [
          account,
          String(row.to_run),
          `delegation_result:${String(id)}`,
          adopted ? "approved" : "rejected",
        ],
      );
    };
    // 同一版本重复决定：幂等，不再记第二条（B17④），但卡照样要关掉。
    if (row.decided_at && Boolean(row.adopted) === adopted) {
      await closeCard();
      return { state: adopted ? "adopted" : "dismissed", adopted };
    }
    await client.query(
      "update delegation set adopted=$3, decided_at=now() where account_id=$1 and id=$2",
      [account, id, adopted],
    );
    const question = String((row.request as { question?: string })?.question ?? "研究问题");
    await note(
      client,
      account,
      String(row.from_dossier),
      adopted
        ? `采用了群研对「${question}」的结果（委托 ${String(id).slice(0, 8)}）`
        : `没有采用群研对「${question}」的结果（委托 ${String(id).slice(0, 8)}）`,
    );
    await closeCard();
    return { state: adopted ? "adopted" : "dismissed", adopted };
  });
}

/** 结果卡内容（契约 §6 的 DelegationResult）：重复回调更新同一张卡、版本递增。 */
export async function buildDelegationResult(
  client: pg.PoolClient,
  account: string,
  row: DelegationRow,
  report: {
    state: string;
    claims: { id: string; text: string; status: string }[];
    evidence: { id: string; title: string; locator: string }[];
    limits: string[];
    gaps: string[];
  },
): Promise<Record<string, unknown>> {
  const version = Number(row.result_version ?? 0) + 1;
  const researchDossierId = row.to_dossier ? String(row.to_dossier) : "";
  const runId = row.to_run ? String(row.to_run) : "";
  return {
    delegationId: String(row.id),
    version,
    researchDossierId,
    runId,
    outcome:
      report.state === "final"
        ? "done"
        : report.state === "unresolved"
          ? "unresolved"
          : "partial",
    claims: report.claims.slice(0, 10),
    evidence: report.evidence.slice(0, 10),
    artifacts: [],
    limits: report.limits.slice(0, 6),
    openQuestions: report.gaps.slice(0, 6),
    href: `/research/swarm/${runId}`,
  };
}

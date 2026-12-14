import { randomUUID } from "node:crypto";
import type pg from "pg";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";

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
  if (fromBench === "exploration") {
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

const view = (row: DelegationRow & { result_ref?: unknown }): DelegationView => ({
  id: String(row.id),
  state:
    row.state === "awaiting_confirm"
      ? "awaiting_confirm"
      : row.result_version > 0
        ? "done"
        : "running",
  fromBench: String(row.from_bench),
  fromDossierId: String(row.from_dossier),
  toBench: String(row.to_bench),
  researchDossierId: row.to_dossier ? String(row.to_dossier) : null,
  runId: row.to_run ? String(row.to_run) : null,
  resultVersion: Number(row.result_version ?? 0),
  adopted: Boolean(row.adopted),
  result: parseResult((row as { result_ref?: unknown }).result_ref),
  request: (row.request ?? {}) as Record<string, unknown>,
  createdAt: new Date(row.created_at).toISOString(),
});

export async function createDelegation(
  db: Database,
  account: string,
  input: {
    fromBench: string;
    fromDossierId: string;
    question: string;
    background?: string;
    materials?: { ref: string; version?: string }[];
    expected?: string;
    constraints?: string;
  },
  idempotencyKey: string,
): Promise<DelegationView> {
  return db.withAccount(account, async (client) => {
    // 按 Idempotency-Key 幂等：同一份委托重复提交返回同一个 id。
    const existing = (
      await client.query(
        `select * from delegation
          where account_id=$1 and request->>'idempotencyKey'=$2 limit 1`,
        [account, idempotencyKey],
      )
    ).rows[0] as DelegationRow | undefined;
    if (existing) return view(existing);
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
    const request = {
      question: input.question,
      background: input.background ?? null,
      materials: input.materials ?? [],
      expected: input.expected ?? null,
      constraints: input.constraints ?? null,
      mode: "swarm",
      idempotencyKey,
    };
    await client.query(
      `insert into delegation(id,account_id,from_dossier,from_bench,to_bench,request,budget_cny,state)
       values($1,$2,$3,$4,'research',$5,8,'awaiting_confirm')`,
      [id, account, input.fromDossierId, input.fromBench, JSON.stringify(request)],
    );
    return view(
      (
        await client.query("select * from delegation where account_id=$1 and id=$2", [
          account,
          id,
        ])
      ).rows[0] as DelegationRow,
    );
  });
}

export async function listDelegations(
  db: Database,
  account: string,
  fromDossierId: string,
): Promise<DelegationView[]> {
  return db.withAccount(account, async (client) => {
    const { rows } = await client.query(
      `select * from delegation
        where account_id=$1 and from_dossier=$2
        order by created_at desc limit 20`,
      [account, fromDossierId],
    );
    return (rows as (DelegationRow & { result_ref?: unknown })[]).map(view);
  });
}

export async function getDelegation(
  db: Database,
  account: string,
  id: string,
): Promise<DelegationView> {
  return db.withAccount(account, async (client) => {
    const row = (
      await client.query("select * from delegation where account_id=$1 and id=$2", [account, id])
    ).rows[0] as DelegationRow | undefined;
    if (!row) throw new ApiFailure("DELEGATION_NOT_FOUND", 404, "找不到这份委托。");
    return view(row);
  });
}

export async function confirmDelegation(
  db: Database,
  account: string,
  id: string,
  start: (researchDossierId: string, question: string) => Promise<{ runId: string }>,
  createDossier: (
    client: pg.PoolClient,
    account: string,
    input: { bench: string; kind?: string; title: string; intent: string },
  ) => Promise<{ id: string }>,
): Promise<{ researchDossierId: string; runId: string }> {
  const prepared = await db.withAccount(account, async (client) => {
    const row = (
      await client.query("select * from delegation where account_id=$1 and id=$2 for update", [
        account,
        id,
      ])
    ).rows[0] as DelegationRow | undefined;
    if (!row) throw new ApiFailure("DELEGATION_NOT_FOUND", 404, "找不到这份委托。");
    // 已经确认过：返回同一份档案与运行（幂等）。
    if (row.to_dossier && row.to_run)
      return { researchDossierId: String(row.to_dossier), runId: String(row.to_run) };
    const request = (row.request ?? {}) as {
      question?: string;
      background?: string;
      expected?: string;
      constraints?: string;
    };
    const dossier = await createDossier(client, account, {
      bench: "research",
      kind: "topic",
      title: `委托：${String(request.question ?? "研究问题").slice(0, 40)}`,
      intent: String(request.question ?? ""),
    });
    await client.query(
      "update delegation set to_dossier=$3, state='running' where account_id=$1 and id=$2",
      [account, id, dossier.id],
    );
    return {
      researchDossierId: dossier.id,
      runId: "",
      prompt: composeDelegationPrompt(request, String(row.from_bench)),
    };
  });
  if (prepared.runId) return prepared;
  const started = await start(prepared.researchDossierId, prepared.prompt as string);
  await db.withAccount(account, (client) =>
    client.query(
      "update delegation set to_run=$3, state='running' where account_id=$1 and id=$2",
      [account, id, started.runId],
    ),
  );
  return { researchDossierId: prepared.researchDossierId, runId: started.runId };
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

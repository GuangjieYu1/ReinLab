/**
 * PRD 49：解语花的「模式 B / 模式 A」花钱闸门。
 *
 * 状态只存在 run.input（autonomy / paidApprovals），零 DB 迁移：
 * - 模式 B（默认 `ask`）：任何花钱动作都先落一张 pending 确认卡，绝不擅自调上游；
 * - 模式 A（`auto`）：`spentCny + 峰值估算 <= budgetCny` 时原子预留后直接执行；
 *   实际费用已知就把差额退回，用量未知就保留峰值预留（绝不记 0），超额自动熔断回确认卡。
 */

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AutonomyState, BoardRef, CreativeCny, PaidApproval, PaidApprovalProgress } from '@reinlab/contracts';
import { ApiFailure } from '../api/errors';
import { currentPeriod } from '../budget';
import type { Database } from '../db/database';
import { appendEvents } from './events';

export const DEFAULT_AUTONOMY_BUDGET_CNY = 5;
export const MAX_AUTONOMY_BUDGET_CNY = 50;

const round6 = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;
const cny = (value: number): string => `¥${value.toFixed(2)}`;

export type AutonomySnapshot = {
  runId: string;
  autonomy: AutonomyState;
  approvals: PaidApproval[];
};

export function defaultAutonomy(): AutonomyState {
  return {
    mode: 'ask',
    budgetCny: DEFAULT_AUTONOMY_BUDGET_CNY,
    spentCny: 0,
    remainingCny: DEFAULT_AUTONOMY_BUDGET_CNY,
    enabledAt: null,
  };
}

/** 旧 run / 缺字段都按默认托管态归一，remaining 永远由 budget - spent 实算。 */
export function normalizeAutonomy(raw: unknown): AutonomyState {
  const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const mode = row.mode === 'auto' ? 'auto' : 'ask';
  const rawBudget = Number(row.budgetCny);
  const budgetCny = Number.isFinite(rawBudget)
    ? round6(Math.min(MAX_AUTONOMY_BUDGET_CNY, Math.max(0, rawBudget)))
    : DEFAULT_AUTONOMY_BUDGET_CNY;
  const rawSpent = Number(row.spentCny);
  const spentCny = Number.isFinite(rawSpent) ? round6(Math.max(0, rawSpent)) : 0;
  return {
    mode,
    budgetCny,
    spentCny,
    remainingCny: round6(Math.max(0, budgetCny - spentCny)),
    enabledAt: typeof row.enabledAt === 'string' && row.enabledAt.trim() ? row.enabledAt : null,
  };
}

const approvalsOf = (raw: unknown): PaidApproval[] => (Array.isArray(raw) ? (raw.filter((item) => item && typeof item === 'object') as PaidApproval[]) : []);

/** 50：执行中的花钱确认卡实时阶段进度（内存态，不写 DB；完成或失败时自动清理）。 */
const APPROVAL_PROGRESS = new Map<string, PaidApprovalProgress>();
/** 50：模式 A 执行中尚未落库的瞬态审批卡（让 3s 轮询与刷新也能持续看到进度条，不闪消失）。 */
const ACTIVE_AUTO_APPROVALS = new Map<string, PaidApproval>();

export function setApprovalProgress(approvalId: string, progress: PaidApprovalProgress): void {
  const prev = APPROVAL_PROGRESS.get(approvalId);
  const next: PaidApprovalProgress = {
    ...progress,
    startedAt: progress.startedAt ?? prev?.startedAt ?? new Date().toISOString(),
  };
  APPROVAL_PROGRESS.set(approvalId, next);
  const active = ACTIVE_AUTO_APPROVALS.get(approvalId);
  if (active) ACTIVE_AUTO_APPROVALS.set(approvalId, { ...active, progress: next });
}

export function clearApprovalProgress(approvalId: string): void {
  APPROVAL_PROGRESS.delete(approvalId);
  ACTIVE_AUTO_APPROVALS.delete(approvalId);
}

const attachProgress = (approval: PaidApproval): PaidApproval => {
  if (approval.status !== 'approved') return approval;
  const progress = APPROVAL_PROGRESS.get(approval.id);
  return progress ? { ...approval, progress } : approval;
};

type InputRow = { input: Record<string, unknown> | null; dossier_id?: string };

const rowOf = async (client: pg.PoolClient, account: string, runId: string): Promise<InputRow> => {
  const row = (
    await client.query<InputRow>('select input, dossier_id from run where account_id=$1 and id=$2', [account, runId])
  ).rows[0];
  if (!row) throw new ApiFailure('RUN_NOT_FOUND', 404, '这条会话不在了。');
  return row;
};

export const inputOf = (row: InputRow): Record<string, unknown> => (row.input && typeof row.input === 'object' ? row.input : {});

/** 读当前档案最近一条 companion 会话；没有就 null。 */
export async function latestCompanionRunId(
  client: pg.PoolClient,
  account: string,
  dossier: string,
): Promise<string | null> {
  const row = (
    await client.query<{ id: string }>(
      `select id from run
        where account_id=$1 and dossier_id=$2 and mode='creative'
          and input->>'role'='companion' and state <> 'cancelled'
        order by created_at desc limit 1`,
      [account, dossier],
    )
  ).rows[0];
  return row?.id ?? null;
}

export async function readAutonomyState(
  client: pg.PoolClient,
  input: { account: string; runId: string; dossier?: string },
): Promise<AutonomySnapshot> {
  const row = await rowOf(client, input.account, input.runId);
  if (input.dossier && row.dossier_id && row.dossier_id !== input.dossier)
    throw new ApiFailure('RUN_NOT_FOUND', 404, '这条会话不属于当前档案。');
  const data = inputOf(row);
  const persisted = approvalsOf(data.paidApprovals).map(attachProgress);
  const persistedIds = new Set(persisted.map((item) => item.id));
  const transient = [...ACTIVE_AUTO_APPROVALS.values()].filter(
    (item) => item.runId === input.runId && !persistedIds.has(item.id),
  );
  return {
    runId: input.runId,
    autonomy: normalizeAutonomy(data.autonomy),
    approvals: [...persisted, ...transient],
  };
}

/** 写整份托管态（POST 切模式 / 建默认态）。 */
export async function writeAutonomy(
  client: pg.PoolClient,
  account: string,
  runId: string,
  autonomy: AutonomyState,
): Promise<AutonomyState> {
  const row = (
    await client.query<InputRow>(
      `update run
          set input = jsonb_set(coalesce(input,'{}'::jsonb), '{autonomy}', $3::jsonb, true)
        where account_id=$1 and id=$2
        returning input`,
      [account, runId, JSON.stringify(normalizeAutonomy(autonomy))],
    )
  ).rows[0];
  if (!row) throw new ApiFailure('RUN_NOT_FOUND', 404, '这条会话不在了。');
  return normalizeAutonomy(inputOf(row).autonomy);
}

/**
 * 原子预留：只有 mode=auto 且 spent + estimate <= budget 才更新成功。
 * 返回预留后的托管态；抢不到（模式 B / 余额不足 / 并发变化）返回 null，由调用方落确认卡。
 */
async function reserveAutoBudget(
  client: pg.PoolClient,
  account: string,
  runId: string,
  estimate: number,
): Promise<AutonomyState | null> {
  const row = (
    await client.query<InputRow>(
      `update run
          set input = jsonb_set(
                jsonb_set(
                  coalesce(input,'{}'::jsonb),
                  '{autonomy,spentCny}',
                  to_jsonb(round(coalesce((input->'autonomy'->>'spentCny')::numeric, 0) + $3::numeric, 6))
                ),
                '{autonomy,remainingCny}',
                to_jsonb(greatest(0, round(
                  coalesce((input->'autonomy'->>'budgetCny')::numeric, 5)
                  - (coalesce((input->'autonomy'->>'spentCny')::numeric, 0) + $3::numeric), 6
                )))
              )
        where account_id=$1 and id=$2
          and coalesce(input->'autonomy'->>'mode','ask') = 'auto'
          and coalesce((input->'autonomy'->>'spentCny')::numeric, 0) + $3::numeric
              <= coalesce((input->'autonomy'->>'budgetCny')::numeric, 5) + 0.0000001
        returning input`,
      [account, runId, estimate],
    )
  ).rows[0];
  return row ? normalizeAutonomy(inputOf(row).autonomy) : null;
}

/** 结算：refund = 峰值预留 - 实际费用（未知/失败时 refund = 峰值，保留占用或全退）。 */
async function settleAutoBudget(
  client: pg.PoolClient,
  account: string,
  runId: string,
  refund: number,
): Promise<AutonomyState> {
  const row = (
    await client.query<InputRow>(
      `update run
          set input = jsonb_set(
                jsonb_set(
                  coalesce(input,'{}'::jsonb),
                  '{autonomy,spentCny}',
                  to_jsonb(greatest(0, round(coalesce((input->'autonomy'->>'spentCny')::numeric, 0) - $3::numeric, 6)))
                ),
                '{autonomy,remainingCny}',
                to_jsonb(greatest(0, round(
                  coalesce((input->'autonomy'->>'budgetCny')::numeric, 5)
                  - greatest(0, coalesce((input->'autonomy'->>'spentCny')::numeric, 0) - $3::numeric), 6
                )))
              )
        where account_id=$1 and id=$2
        returning input`,
      [account, runId, refund],
    )
  ).rows[0];
  if (!row) throw new ApiFailure('RUN_NOT_FOUND', 404, '这条会话不在了。');
  return normalizeAutonomy(inputOf(row).autonomy);
}

async function ensureAutonomy(
  client: pg.PoolClient,
  account: string,
  runId: string,
  autonomy: AutonomyState,
): Promise<void> {
  await client.query(
    `update run
        set input = jsonb_set(coalesce(input,'{}'::jsonb), '{autonomy}', $3::jsonb, true)
      where account_id=$1 and id=$2 and (input->'autonomy') is null`,
    [account, runId, JSON.stringify(normalizeAutonomy(autonomy))],
  );
}

/** 追加一张确认卡并广播；返回更新后的托管态。 */
export async function appendApproval(
  client: pg.PoolClient,
  input: { account: string; dossier: string; runId: string; approval: PaidApproval; autonomy: AutonomyState },
): Promise<AutonomyState> {
  await ensureAutonomy(client, input.account, input.runId, input.autonomy);
  const row = (
    await client.query<InputRow>(
      `update run
          set input = jsonb_set(
                coalesce(input,'{}'::jsonb),
                '{paidApprovals}',
                coalesce(input->'paidApprovals','[]'::jsonb) || $3::jsonb,
                true
              )
        where account_id=$1 and id=$2
        returning input`,
      [input.account, input.runId, JSON.stringify([input.approval])],
    )
  ).rows[0];
  if (!row) throw new ApiFailure('RUN_NOT_FOUND', 404, '这条会话不在了。');
  const autonomy = normalizeAutonomy(inputOf(row).autonomy);
  await broadcastApproval(client, {
    account: input.account,
    dossier: input.dossier,
    runId: input.runId,
    autonomy,
    approval: input.approval,
  });
  return autonomy;
}

/** 就地改一张确认卡（approved → executed/failed/rejected）。 */
export async function patchApproval(
  client: pg.PoolClient,
  input: {
    account: string;
    dossier: string;
    runId: string;
    approvalId: string;
    patch: Partial<PaidApproval>;
    autonomy: AutonomyState;
  },
): Promise<{ approval: PaidApproval; autonomy: AutonomyState }> {
  const row = (
    await client.query<InputRow>('select input from run where account_id=$1 and id=$2 for update', [input.account, input.runId])
  ).rows[0];
  if (!row) throw new ApiFailure('RUN_NOT_FOUND', 404, '这条会话不在了。');
  const data = inputOf(row);
  const approvals = approvalsOf(data.paidApprovals);
  const index = approvals.findIndex((item) => item.id === input.approvalId);
  if (index < 0) throw new ApiFailure('APPROVAL_NOT_FOUND', 404, '找不到这张花钱确认卡。');
  const approval: PaidApproval = { ...approvals[index]!, ...input.patch };
  if (approval.status !== 'approved') clearApprovalProgress(approval.id);
  approvals[index] = approval;
  const updated = (
    await client.query<InputRow>(
      `update run
          set input = jsonb_set(
                jsonb_set(coalesce(input,'{}'::jsonb), '{autonomy}', $3::jsonb, true),
                '{paidApprovals}', $4::jsonb, true
              )
        where account_id=$1 and id=$2
        returning input`,
      [input.account, input.runId, JSON.stringify(normalizeAutonomy(input.autonomy)), JSON.stringify(approvals)],
    )
  ).rows[0];
  if (!updated) throw new ApiFailure('RUN_NOT_FOUND', 404, '这条会话不在了。');
  const autonomy = normalizeAutonomy(inputOf(updated).autonomy);
  await broadcastApproval(client, {
    account: input.account,
    dossier: input.dossier,
    runId: input.runId,
    autonomy,
    approval,
  });
  return { approval, autonomy };
}

export async function broadcastApproval(
  client: pg.PoolClient,
  input: { account: string; dossier: string; runId: string; autonomy: AutonomyState; approval: PaidApproval | null },
): Promise<void> {
  await appendEvents(client, { account: input.account, dossier: input.dossier }, [
    {
      type: 'creative.approval',
      data: { runId: input.runId, autonomy: input.autonomy, approval: input.approval },
    },
  ]);
}

/** 账号月度可用额度（与各花钱路由同一口径：月上限 - 已占用 - 拆解预留）。 */
export async function accountAvailableCny(client: pg.PoolClient, account: string): Promise<number> {
  const cap = (await client.query<{ cap: string }>('select monthly_budget_cny::text cap from account where id=$1', [account])).rows[0];
  if (!cap) throw new ApiFailure('ACCOUNT_NOT_READY', 404, '账户尚未完成初始化。');
  const period = currentPeriod();
  const occupied = (
    await client.query<{ amount: string }>(
      'select coalesce(sum(greatest(amount_cny,spent_cny)),0)::text amount from budget_allocation where parent_id is null and period=$1',
      [period],
    )
  ).rows[0].amount;
  const reserved = (
    await client.query<{ amount: string }>(
      'select coalesce(sum(reserved_cny),0)::text amount from vault_decomposition where account_id=$1 and reserved_cny>0',
      [account],
    )
  ).rows[0].amount;
  return Math.max(0, Number(cap.cap) - Number(occupied) - Number(reserved));
}

export type PaidGateSpec = {
  tool: string;
  title: string;
  detail: string;
  estimatedMaxCny: number;
  args: Record<string, unknown>;
};

export type PaidExecutionResult = {
  ok?: boolean;
  text: string;
  refs?: BoardRef[];
  step?: string;
  resultSummary?: string;
  /** 精确已知费用 / { value:null, known:false }（未知不记 0）。 */
  cost?: CreativeCny | null;
};

export type PaidGateOutcome = {
  ok: boolean;
  text: string;
  refs: BoardRef[];
  step?: string;
  approval?: PaidApproval | null;
  autonomy: AutonomyState;
  cost?: CreativeCny | null;
  /** 本次是否真的执行了花钱上游（false = 只落了确认卡）。 */
  executed: boolean;
};

export type PaidGateContext = {
  client: pg.PoolClient;
  /** 给了 db 时把预留与结算拆成各自独立短事务，避免调花钱上游期间长持 run 行锁。 */
  db?: Database;
  account: string;
  dossier: string;
  runId: string;
};

const newApproval = (input: {
  runId: string;
  spec: PaidGateSpec;
  estimate: number;
}): PaidApproval => ({
  id: randomUUID(),
  runId: input.runId,
  tool: input.spec.tool,
  title: input.spec.title,
  detail: input.spec.detail,
  estimatedMaxCny: round6(input.estimate),
  args: input.spec.args,
  status: 'pending',
  cost: null,
  resultSummary: null,
  error: null,
  createdAt: new Date().toISOString(),
});

const costLine = (cost: CreativeCny | null | undefined, estimate: number, autonomy: AutonomyState): string => {
  if (cost?.known && cost.value !== null) return `本次 ${cny(cost.value)}，托管剩余 ${cny(autonomy.remainingCny)}。`;
  return `本次用量未知，按峰值 ${cny(estimate)} 预留，托管剩余 ${cny(autonomy.remainingCny)}。`;
};

export type ProgressReporter = (stage: string, ratio?: number | null) => void;

/**
 * 所有花钱工具的唯一入口。
 * 模式 A 额度内：原子预留 → 执行（期间透出实时进度） → 已知费用退差额 / 未知保留峰值 → 记 executed。
 * 模式 B 或模式 A 熔断：落 pending 确认卡，绝不调花钱上游。
 */
export async function paidGate(
  ctx: PaidGateContext,
  spec: PaidGateSpec,
  executeFn: (report?: ProgressReporter) => Promise<PaidExecutionResult>,
): Promise<PaidGateOutcome> {
  const estimate = round6(Math.max(0, Number.isFinite(spec.estimatedMaxCny) ? spec.estimatedMaxCny : 0));
  const withShort = <T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> =>
    ctx.db ? ctx.db.withAccount(ctx.account, fn) : fn(ctx.client);

  const pre = await withShort(async (client) => {
    const state = await readAutonomyState(client, { account: ctx.account, runId: ctx.runId, dossier: ctx.dossier });
    let mode: 'ask' | 'auto' = state.autonomy.mode;
    let reserved: AutonomyState | null = null;
    let accountShort = false;
    if (mode === 'auto') {
      const available = await accountAvailableCny(client, ctx.account);
      if (estimate <= available) {
        reserved = await reserveAutoBudget(client, ctx.account, ctx.runId, estimate);
        if (!reserved) mode = (await readAutonomyState(client, { account: ctx.account, runId: ctx.runId })).autonomy.mode;
      } else {
        accountShort = true;
      }
    }
    return { mode, reserved, accountShort };
  });

  if (pre.mode === 'auto' && pre.reserved) {
    const baseApproval = newApproval({ runId: ctx.runId, spec, estimate });
    const startedAt = new Date().toISOString();
    let lastStage = '';
    let lastPush = 0;
    let closed = false;
    let pendingPush: Promise<void> = Promise.resolve();
    ACTIVE_AUTO_APPROVALS.set(baseApproval.id, {
      ...baseApproval,
      status: 'approved',
      progress: { stage: '托管已放行，正在执行…', ratio: 0.06, startedAt },
    });
    const report: ProgressReporter = (stage, ratio) => {
      if (closed) return;
      const now = Date.now();
      const prog: PaidApprovalProgress = { stage, ratio: ratio ?? null, startedAt };
      setApprovalProgress(baseApproval.id, prog);
      if (!ctx.db || (stage === lastStage && now - lastPush < 2500)) return;
      lastStage = stage;
      lastPush = now;
      pendingPush = pendingPush.then(() =>
        closed
          ? undefined
          : ctx.db!
              .withAccount(ctx.account, (client) =>
                broadcastApproval(client, {
                  account: ctx.account,
                  dossier: ctx.dossier,
                  runId: ctx.runId,
                  autonomy: pre.reserved!,
                  approval: { ...baseApproval, status: 'approved', progress: prog },
                }),
              )
              .catch(() => undefined),
      );
    };
    report('托管已放行，正在执行…', 0.06);
    let result: PaidExecutionResult;
    try {
      result = await executeFn(report);
    } catch (error) {
      closed = true;
      await pendingPush;
      clearApprovalProgress(baseApproval.id);
      const message = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
      const approval: PaidApproval = {
        ...baseApproval,
        status: 'failed',
        cost: { value: null, known: false },
        error: message.slice(0, 300),
      };
      const autonomy = await withShort(async (client) => {
        const next = await settleAutoBudget(client, ctx.account, ctx.runId, estimate);
        await appendApproval(client, { account: ctx.account, dossier: ctx.dossier, runId: ctx.runId, approval, autonomy: next });
        return next;
      });
      return {
        ok: false,
        text: `这次没做成（托管额度已退回）：${message.slice(0, 300)}`,
        refs: [],
        approval,
        autonomy,
        executed: false,
      };
    } finally {
      closed = true;
      await pendingPush;
      clearApprovalProgress(baseApproval.id);
    }

    if (result.ok === false) {
      const failedKnown = result.cost?.known === true && result.cost.value !== null;
      const failedActual = failedKnown ? Number(result.cost!.value) : null;
      const retainPeak = Boolean(result.cost) && !failedKnown;
      const approval: PaidApproval = {
        ...baseApproval,
        status: 'failed',
        cost: failedKnown ? { value: failedActual, known: true } : retainPeak ? { value: null, known: false } : { value: 0, known: true },
        resultSummary: result.resultSummary ?? null,
        error: result.text.slice(0, 300),
      };
      const autonomy = await withShort(async (client) => {
        const next = await settleAutoBudget(client, ctx.account, ctx.runId, failedKnown ? estimate - failedActual! : retainPeak ? 0 : estimate);
        await appendApproval(client, { account: ctx.account, dossier: ctx.dossier, runId: ctx.runId, approval, autonomy: next });
        return next;
      });
      return {
        ok: false,
        text: `这次没做成${retainPeak ? '（未知用量按峰值暂留）' : '（托管额度已退回）'}：${result.text}`,
        refs: result.refs ?? [],
        step: result.step,
        approval,
        autonomy,
        executed: false,
      };
    }

    const known = result.cost?.known === true && result.cost.value !== null;
    const actual = known ? Number(result.cost!.value) : null;
    const approval: PaidApproval = {
      ...baseApproval,
      status: 'executed',
      cost: known ? { value: actual, known: true } : { value: null, known: false },
      resultSummary: result.resultSummary ?? result.text.slice(0, 300),
    };
    const autonomy = await withShort(async (client) => {
      const next = await settleAutoBudget(client, ctx.account, ctx.runId, actual === null ? 0 : estimate - actual);
      await appendApproval(client, { account: ctx.account, dossier: ctx.dossier, runId: ctx.runId, approval, autonomy: next });
      return next;
    });
    return {
      ok: true,
      text: `${result.text}${/[。！？]$/.test(result.text.trim()) ? '' : '。'}${costLine(approval.cost, estimate, autonomy)}`,
      refs: result.refs ?? [],
      step: result.step,
      approval,
      autonomy,
      cost: approval.cost,
      executed: true,
    };
  }

  const mode = pre.mode;
  const accountShort = pre.accountShort;

  // 模式 B / 模式 A 熔断：只落确认卡，绝不调花钱上游。
  const approval = newApproval({ runId: ctx.runId, spec, estimate });
  const { autonomy, after } = await withShort(async (client) => {
    const latest = await readAutonomyState(client, { account: ctx.account, runId: ctx.runId, dossier: ctx.dossier });
    const next = await appendApproval(client, {
      account: ctx.account,
      dossier: ctx.dossier,
      runId: ctx.runId,
      approval,
      autonomy: latest.autonomy,
    });
    return { autonomy: latest.autonomy, after: next };
  });
  const overBudget = autonomy.mode === 'auto' && autonomy.spentCny + estimate > autonomy.budgetCny;
  const meltdown = overBudget
    ? `托管额度剩余 ${cny(after.remainingCny)}，本次预计最高 ${cny(estimate)}，已转为先问你确认。`
    : accountShort
      ? `账户本月可用额度不足，本次预计最高 ${cny(estimate)}，已转为先问你确认。`
      : '';
  return {
    ok: true,
    text: `已发出花钱确认卡（预计最高 ${cny(estimate)}），等创作者点允许后再执行。${meltdown}`,
    refs: [],
    step: '已发确认卡',
    approval,
    autonomy: after,
    executed: false,
  };
}

/** 把 pending 卡原子认领为 approved；已决定过的直接返回（幂等，不重复执行上游）。 */
export async function claimApproval(
  client: pg.PoolClient,
  input: { account: string; runId: string; approvalId: string },
): Promise<{ approval: PaidApproval; autonomy: AutonomyState; claimed: boolean }> {
  const row = (
    await client.query<InputRow>('select input from run where account_id=$1 and id=$2 for update', [input.account, input.runId])
  ).rows[0];
  if (!row) throw new ApiFailure('RUN_NOT_FOUND', 404, '这条会话不在了。');
  const data = inputOf(row);
  const approvals = approvalsOf(data.paidApprovals);
  const index = approvals.findIndex((item) => item.id === input.approvalId);
  if (index < 0) throw new ApiFailure('APPROVAL_NOT_FOUND', 404, '找不到这张花钱确认卡。');
  const current = approvals[index]!;
  const autonomy = normalizeAutonomy(data.autonomy);
  if (current.status !== 'pending') return { approval: current, autonomy, claimed: false };
  const approval: PaidApproval = { ...current, status: 'approved' };
  approvals[index] = approval;
  const updated = (
    await client.query<InputRow>(
      `update run
          set input = jsonb_set(
                jsonb_set(coalesce(input,'{}'::jsonb), '{autonomy}', $3::jsonb, true),
                '{paidApprovals}', $4::jsonb, true
              )
        where account_id=$1 and id=$2
        returning input`,
      [input.account, input.runId, JSON.stringify(autonomy), JSON.stringify(approvals)],
    )
  ).rows[0];
  if (!updated) throw new ApiFailure('RUN_NOT_FOUND', 404, '这条会话不在了。');
  const progress: PaidApprovalProgress = { ratio: 0.05, stage: '已开始执行…', startedAt: new Date().toISOString() };
  setApprovalProgress(approval.id, progress);
  return { approval: { ...approval, progress }, autonomy: normalizeAutonomy(inputOf(updated).autonomy), claimed: true };
}

/** 50：广播执行中的实时进度事件（不写 run.input，只更新内存态与推 SSE）。 */
export async function reportApprovalProgress(
  database: Database,
  input: {
    account: string;
    dossier: string;
    runId: string;
    approval: PaidApproval;
    autonomy: AutonomyState;
    stage: string;
    ratio?: number | null;
    startedAt?: string;
  },
): Promise<void> {
  const progress: PaidApprovalProgress = {
    stage: input.stage,
    ratio: input.ratio ?? null,
    startedAt: input.startedAt ?? input.approval.progress?.startedAt ?? new Date().toISOString(),
  };
  setApprovalProgress(input.approval.id, progress);
  await database
    .withAccount(input.account, (client) =>
      broadcastApproval(client, {
        account: input.account,
        dossier: input.dossier,
        runId: input.runId,
        autonomy: input.autonomy,
        approval: { ...input.approval, status: 'approved', progress },
      }),
    )
    .catch(() => undefined);
}

/** 结算入口给「确认卡 approve」复用：已知费用精确扣（不占托管额度），未知照实留空。 */
export function approvalCostOf(raw: unknown): CreativeCny | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as { value?: unknown; known?: unknown };
  if (row.known === true) {
    const value = Number(row.value);
    return Number.isFinite(value) ? { value, known: true } : { value: null, known: false };
  }
  return { value: null, known: false };
}

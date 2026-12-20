import type pg from "pg";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";

// ── 持久动作队列（swarm_action）──────────────────────────

export type SwarmActionKind = "start" | "advance" | "retry_member" | "finish" | "publish";
export type SwarmActionPayload = Record<string, unknown>;

/** 交给执行器的动作；不含数据库内部租约字段，代次用于提交时 fencing。 */
export type SwarmAction = {
  account: string;
  runId: string;
  key: string;
  kind: SwarmActionKind;
  payload: SwarmActionPayload;
  attempt: number;
  generation: number;
  turnId?: string | null;
};

type ActionRow = {
  account_id: string;
  run_id: string;
  key: string;
  kind: SwarmActionKind;
  payload: unknown;
  attempt: number | string;
  generation: number | string;
  turn_id?: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const parsePayload = (raw: unknown): SwarmActionPayload => {
  if (isRecord(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // 落库的 payload 永远是我们自己写的 JSON；解析失败按空对象处理。
    }
  }
  return {};
};

/** 按 (account_id, run_id, key) on conflict do nothing 幂等入队。返回是否新插入。 */
export async function enqueueAction(
  client: pg.PoolClient,
  input: {
    account: string;
    runId: string;
    key: string;
    kind: SwarmActionKind;
    payload?: unknown;
    nextAt?: Date | string | null;
    turnId?: string | null;
  },
): Promise<boolean> {
  const result = await client.query(
    `insert into swarm_action(account_id,run_id,key,kind,payload,state,next_at,turn_id)
     values($1,$2,$3,$4,$5::jsonb,'pending',coalesce($6::timestamptz, now()),$7::uuid)
     on conflict (account_id, run_id, key) do nothing`,
    [
      input.account,
      input.runId,
      input.key,
      input.kind,
      JSON.stringify(input.payload ?? {}),
      input.nextAt ?? null,
      input.turnId ?? null,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

/** 收尾/取消：把尚未执行完的动作标 cancelled；已租出的动作顺手递增代次，挡住迟到完成。 */
export async function cancelPendingActions(
  client: pg.PoolClient,
  account: string,
  runId: string,
  kinds?: readonly SwarmActionKind[],
  excludeKeys?: readonly string[],
): Promise<number> {
  if (kinds && kinds.length === 0) return 0;
  const result = await client.query(
    `update swarm_action
        set state='cancelled',
            lease_until=null,
            generation=case when state='leased' then generation+1 else generation end,
            updated_at=now()
      where account_id=$1 and run_id=$2
        and state in ('pending','leased')
        and ($3::text[] is null or kind = any($3::text[]))
        and not (key = any($4::text[]))`,
    [account, runId, kinds ? [...kinds] : null, excludeKeys ? [...excludeKeys] : []],
  );
  return result.rowCount ?? 0;
}

// ── 错误分类与重试策略 ───────────────────────────────────

export type ErrorClass = "fatal" | "transient";

const FATAL_STATUSES = new Set([401, 402, 403]);
/** 每动作最多重试 5 次（总退避约 2 分钟，扛住上游网关/模型瞬时抖动）。 */
export const MAX_ACTION_RETRIES = 5;
export const RETRY_BACKOFF_MS = [3_000, 8_000, 15_000, 30_000, 60_000] as const;
const MAX_JITTER_MS = 500;

type ErrorInfo = {
  statuses: Set<number>;
  codes: string[];
  parts: string[];
};

const asStatus = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d{3}$/.test(value)) return Number(value);
  return null;
};

const collectErrorInfo = (error: unknown, depth = 0, info?: ErrorInfo): ErrorInfo => {
  const out: ErrorInfo = info ?? { statuses: new Set<number>(), codes: [], parts: [] };
  if (depth > 3 || error === null || error === undefined) return out;
  if (typeof error === "string") {
    out.parts.push(error);
    return out;
  }
  if (error instanceof Error) {
    out.parts.push(error.message);
  }
  const rec = isRecord(error) ? error : null;
  if (!rec) {
    if (typeof error !== "object") out.parts.push(String(error));
    return out;
  }
  if (typeof rec.message === "string" && rec.message) out.parts.push(rec.message);
  for (const key of ["status", "statusCode"] as const) {
    const status = asStatus(rec[key]);
    if (status !== null) out.statuses.add(status);
  }
  const response = isRecord(rec.response) ? rec.response : null;
  if (response) {
    const status = asStatus(response.status);
    if (status !== null) out.statuses.add(status);
  }
  for (const key of ["code", "type", "name", "error", "reason"] as const) {
    const value = rec[key];
    if (typeof value === "string" && value) {
      out.codes.push(value.toUpperCase());
      out.parts.push(value);
    } else if (typeof value === "number" && key === "code") {
      out.statuses.add(value);
    } else if (isRecord(value) || value instanceof Error) {
      collectErrorInfo(value, depth + 1, out);
    }
  }
  for (const key of ["cause", "extra", "data"] as const) {
    const value = rec[key];
    if (value !== null && value !== undefined) collectErrorInfo(value, depth + 1, out);
  }
  return out;
};

const retryAfterMsOf = (error: unknown): number | undefined => {
  if (!isRecord(error) && !(error instanceof Error)) return undefined;
  const rec = (error instanceof Error ? error : error) as unknown as Record<string, unknown>;
  const extra = isRecord(rec.extra) ? rec.extra : null;
  const cause = isRecord(rec.cause) ? rec.cause : null;
  const response = isRecord(rec.response) ? rec.response : null;
  for (const value of [
    rec.retryAfterMs,
    extra?.retryAfterMs,
    cause?.retryAfterMs,
    response?.retryAfterMs,
  ]) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  const headersCandidates: unknown[] = [
    rec.headers,
    response?.headers,
    extra?.headers,
  ];
  for (const headers of headersCandidates) {
    if (!headers) continue;
    let raw: unknown;
    if (isRecord(headers) && typeof headers.get === "function") {
      try {
        raw = (headers.get as (key: string) => unknown).call(headers, "retry-after");
      } catch {
        raw = undefined;
      }
    } else if (isRecord(headers)) {
      raw = headers["retry-after"] ?? headers["Retry-After"];
    }
    const parsed = parseRetryAfter(raw);
    if (parsed !== undefined) return parsed;
  }
  const retryAfter = rec.retryAfter ?? extra?.retryAfter;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0)
    return retryAfter * 1000;
  return parseRetryAfter(retryAfter);
};

const parseRetryAfter = (raw: unknown): number | undefined => {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw * 1000;
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
};

/**
 * 区分不可重试的致命错与可重试的瞬时错。
 * 致命：402/401/403、QUOTA、Insufficient Balance、CONTRACT_INVALID —— 绝不重试，也不触发付费收尾。
 * 瞬时：网络抖动、429、5xx、KERNEL_SESSION_RESTORE_FAILED、MAX_TOKENS、ETIMEDOUT、fetch failed。
 */
export function classifyError(error: unknown): ErrorClass {
  const info = collectErrorInfo(error);
  if ([...info.statuses].some((status) => FATAL_STATUSES.has(status))) return "fatal";
  const combined = `${info.codes.join(" ")} ${info.parts.join(" ")}`.toUpperCase();
  if (
    combined.includes("CONTRACT_INVALID") ||
    combined.includes("QUOTA") ||
    combined.includes("INSUFFICIENT BALANCE") ||
    combined.includes("INSUFFICIENT_BALANCE") ||
    /\b(?:401|402|403)\b/.test(combined)
  )
    return "fatal";
  // 明确列出的瞬错；其余未知错误也按瞬时处理（最多重试两次后失败）。
  if ([...info.statuses].some((status) => status === 429 || (status >= 500 && status <= 599)))
    return "transient";
  if (
    combined.includes("KERNEL_SESSION_RESTORE_FAILED") ||
    combined.includes("MAX_TOKENS") ||
    combined.includes("ETIMEDOUT") ||
    combined.includes("FETCH FAILED") ||
    combined.includes("429") ||
    /\b5\d{2}\b/.test(combined)
  )
    return "transient";
  return "transient";
}

const backoffMsFor = (attempt: number, error: unknown, random = Math.random): number => {
  const base = RETRY_BACKOFF_MS[Math.min(Math.max(attempt, 1), RETRY_BACKOFF_MS.length) - 1];
  const jitter = Math.floor(random() * (MAX_JITTER_MS + 1));
  const backoff = base + jitter;
  const retryAfter = retryAfterMsOf(error) ?? 0;
  return Math.max(backoff, retryAfter);
};

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message.slice(0, 4000);
  if (isRecord(error) && typeof error.message === "string") return error.message.slice(0, 4000);
  if (typeof error === "string") return error.slice(0, 4000);
  try {
    return JSON.stringify(error).slice(0, 4000);
  } catch {
    return String(error).slice(0, 4000);
  }
};

// ── 驱动（租约认领 + 代次 fencing）───────────────────────

export type SwarmDriverOptions = {
  db: Database;
  listAccounts: () => Promise<string[]> | string[];
  onExecuteAction: (action: SwarmAction) => Promise<unknown>;
  /** 判断某 run 是否还有本进程活着的回合；恢复扫描据此决定是否补派动作。 */
  isLive?: (runId: string) => boolean;
  /** isLive 的另一种注入方式（直接给 kernel 形状）。 */
  kernel?: { isLive: (runId: string) => boolean };
  /** 动作致命失败或重试耗尽后的收口回调（SwarmService 用它把 swarm_run 落终态）。 */
  onActionFailed?: (
    action: SwarmAction,
    error: unknown,
    kind: "fatal" | "exhausted",
  ) => Promise<void> | void;
  /** 首次因 80% 费用软水位切入 near_limit 时的回调（幂等催交结构化交付）。 */
  onNearLimit?: (input: {
    account: string;
    runId: string;
    planVersion: number;
    round: number;
  }) => Promise<void> | void;
  pollMs?: number;
  leaseMs?: number;
  now?: () => number | Date;
};

const DEFAULT_POLL_MS = 2000;
const DEFAULT_LEASE_MS = 60_000;
const CLAIM_BATCH = 20;

const toAction = (row: ActionRow): SwarmAction => ({
  account: String(row.account_id),
  runId: String(row.run_id),
  key: String(row.key),
  kind: String(row.kind) as SwarmActionKind,
  payload: parsePayload(row.payload),
  attempt: Number(row.attempt ?? 0),
  generation: Number(row.generation ?? 0),
  ...(row.turn_id ? { turnId: String(row.turn_id) } : {}),
});

export class SwarmDriver {
  private readonly db: Database;
  private readonly listAccounts: () => Promise<string[]> | string[];
  private readonly onExecuteAction: (action: SwarmAction) => Promise<unknown>;
  private readonly isLive?: (runId: string) => boolean;
  private readonly onActionFailed?: (
    action: SwarmAction,
    error: unknown,
    kind: "fatal" | "exhausted",
  ) => Promise<void> | void;
  private readonly onNearLimit?: (input: {
    account: string;
    runId: string;
    planVersion: number;
    round: number;
  }) => Promise<void> | void;
  private readonly pollMs: number;
  private readonly leaseMs: number;
  private readonly now: () => number | Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  private active = true;
  private scanning = false;

  constructor(options: SwarmDriverOptions) {
    this.db = options.db;
    this.listAccounts = options.listAccounts;
    this.onExecuteAction = options.onExecuteAction;
    this.isLive =
      options.isLive ??
      (options.kernel ? (runId: string) => options.kernel!.isLive(runId) : undefined);
    this.onActionFailed = options.onActionFailed;
    this.onNearLimit = options.onNearLimit;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private nowMs(): number {
    const value = this.now();
    if (value instanceof Date) return value.getTime();
    return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
  }

  async start(): Promise<void> {
    if (this.timer) return;
    this.active = true;
    // 仅在进程启动时做一次活跃 run 对账恢复，绝不在每拍 2s 轮询里运行，
    // 避免撞上 kernel 回合结束到 onTurnEnd 之间 1200ms 窗口误判崩溃重派。
    await this.recoverOnStartup().catch((error) => {
      console.error(
        JSON.stringify({ code: "SWARM_DRIVER_RECOVER_FAILED", message: errorMessageOf(error) }),
      );
    });
    await this.scanOnce().catch((error) => {
      console.error(
        JSON.stringify({ code: "SWARM_DRIVER_SCAN_FAILED", message: errorMessageOf(error) }),
      );
    });
    if (!this.active || this.timer) return;
    this.timer = setInterval(() => {
      if (!this.active) return;
      void this.scanOnce().catch((error) => {
        console.error(
          JSON.stringify({ code: "SWARM_DRIVER_SCAN_FAILED", message: errorMessageOf(error) }),
        );
      });
    }, this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 提交事务后立刻唤醒一拍（不等定时轮询）；重复调用由 scanning 去重。 */
  async tick(): Promise<number> {
    return this.scanOnce();
  }

  async scanOnce(): Promise<number> {
    if (!this.active || this.scanning) return 0;
    this.scanning = true;
    try {
      const accounts = await this.listAccounts();
      let processed = 0;
      for (const account of accounts ?? []) {
        if (!this.active) break;
        processed += await this.scanAccount(String(account));
      }
      return processed;
    } finally {
      this.scanning = false;
    }
  }

  async scanAccount(account: string): Promise<number> {
    if (!this.active) return 0;
    const nearLimitRuns: Array<{
      account: string;
      runId: string;
      planVersion: number;
      round: number;
    }> = [];
    const claimed = await this.db.withAccount(account, async (client) => {
      // 硬时限巡检：单回合耗时超过 limit_minutes 时主动切 finishing 并排收尾与 240s（4 分钟）宽限兜底，
      // 不必被动苦等长回合自然返回，同时给足负责人组装完整结构化交付与成稿的时间。
      const expired = (
        await client.query(
          `select run_id, plan_version, round, limit_minutes, active_ms, active_since
             from swarm_run
            where account_id=$1
              and driver_version >= 2
              and state in ('running','near_limit')
              and active_since is not null
              and (active_ms + greatest(0, extract(epoch from (now() - active_since)) * 1000))
                  >= greatest(1, limit_minutes) * 60000
            order by updated_at asc
            limit 20
            for update skip locked`,
          [account],
        )
      ).rows as Array<{
        run_id: string;
        plan_version: number | string;
        round: number | string;
      }>;
      for (const row of expired) {
        const runId = String(row.run_id);
        const planVersion = Number(row.plan_version ?? 1);
        const round = Number(row.round ?? 1);
        const deadline = new Date(this.nowMs() + 240_000);
        const updated = await client.query(
          `update swarm_run
              set state='finishing', finish_reason='limit', finish_deadline=$3,
                  state_reason='已达时间上限，正在优雅收尾', updated_at=now()
            where account_id=$1 and run_id=$2 and state in ('running','near_limit')`,
          [account, runId, deadline],
        );
        if ((updated.rowCount ?? 0) > 0) {
          await enqueueAction(client, {
            account,
            runId,
            key: `finish:hard-time:v${planVersion}:r${round}`,
            kind: "finish",
            payload: { planVersion, round, finishReason: "limit" },
          });
          await enqueueAction(client, {
            account,
            runId,
            key: `finish-timeout:hard-time:v${planVersion}:r${round}`,
            kind: "finish",
            payload: { timeout: true },
            nextAt: deadline,
          });
        }
      }
      // 费用软水位巡检：仅计已结算 + 未知费用（不把在途高估预留算入软水位，避免 2 元短约被并发预留误杀）；
      // 100% 硬预算仍由 spendGuard 含在途预留严格拦截。
      const nearLimit = await client.query(
        `update swarm_run r
            set state='near_limit',
                state_reason='快到额度了（费用接近预算上限，停止新开检索进入收敛）',
                updated_at=now()
          where r.account_id=$1
            and r.driver_version >= 2
            and r.state='running'
            and coalesce((r.contract->'budget'->>'maxCny')::numeric, 0) > 0
            and (
              select coalesce(sum(case when h.state='settled' then coalesce(h.actual_cny, h.reserved_cny)
                                       when h.state='unknown' then h.reserved_cny
                                       else 0 end), 0)
                from swarm_spend_hold h
               where h.account_id=r.account_id and h.run_id=r.run_id
            ) >= coalesce((r.contract->'budget'->>'maxCny')::numeric, 0) * 0.8
          returning r.run_id, r.plan_version, r.round`,
        [account],
      );
      for (const row of nearLimit.rows as Array<Record<string, any>>) {
        nearLimitRuns.push({
          account,
          runId: String(row.run_id),
          planVersion: Number(row.plan_version ?? 1),
          round: Number(row.round ?? 1),
        });
      }
      const result = await client.query(
        `with due as (
           select account_id, run_id, key
             from swarm_action
            where account_id=$1
              and (
                (state='pending' and next_at <= now())
                or (state='leased' and lease_until < now())
              )
            order by next_at asc
            limit $2
            for update skip locked
         )
         update swarm_action a
            set state='leased',
                attempt=a.attempt+1,
                generation=a.generation+1,
                lease_until=now() + ($3 * interval '1 millisecond'),
                updated_at=now()
           from due
          where a.account_id=due.account_id
            and a.run_id=due.run_id
            and a.key=due.key
         returning a.account_id, a.run_id, a.key, a.kind, a.payload, a.attempt, a.generation, a.turn_id`,
        [account, CLAIM_BATCH, this.leaseMs],
      );
      return (result.rows as ActionRow[]).map(toAction);
    });
    for (const near of nearLimitRuns) {
      if (!this.onNearLimit) break;
      try {
        await this.onNearLimit(near);
      } catch (error) {
        console.error(
          JSON.stringify({
            code: "SWARM_NEAR_LIMIT_NUDGE_FAILED",
            run: near.runId,
            message: errorMessageOf(error),
          }),
        );
      }
    }
    let processed = 0;
    for (const action of claimed) {
      await this.executeClaimed(action);
      processed += 1;
    }
    return processed;
  }

  private async notifyActionFailed(
    action: SwarmAction,
    error: unknown,
    kind: "fatal" | "exhausted",
  ): Promise<void> {
    if (!this.onActionFailed) return;
    try {
      await this.onActionFailed(action, error, kind);
    } catch (callbackError) {
      console.error(
        JSON.stringify({
          code: "SWARM_DRIVER_ACTION_FAILED_CALLBACK_FAILED",
          run: action.runId,
          key: action.key,
          message: errorMessageOf(callbackError),
        }),
      );
    }
  }

  private async executeClaimed(action: SwarmAction): Promise<void> {
    try {
      await this.onExecuteAction(action);
      await this.recordOutcome(action, { state: "done" });
    } catch (error) {
      const errorClass = classifyError(error);
      const message = errorMessageOf(error);
      const errorInfo = collectErrorInfo(error);
      const sessionBusy =
        errorInfo.codes.some((code) => code.includes("SESSION_BUSY") || code.includes("TURN_PENDING") || code.includes("BACKFILL_ACTION_STALE")) ||
        errorInfo.parts.some((part) => /\b(?:SESSION_BUSY|TURN_PENDING)\b/i.test(part));
      // SESSION_BUSY / TURN_PENDING 是收尾/续跑与回合让出会话之间的竞态：可延后重排，
      // 回退本次认领递增的 attempt，不消耗重试次数，更不能直接标 failed 放弃。
      if (sessionBusy) {
        const delay = backoffMsFor(Math.max(1, action.attempt), error);
        await this.recordOutcome(action, {
          state: "pending",
          nextAt: new Date(this.nowMs() + delay),
          error: message,
          decrementAttempt: true,
        });
        return;
      }
      if (errorClass === "fatal") {
        // 致命错误绝不重试，也不触发付费收尾。
        await this.recordOutcome(action, { state: "failed", error: message });
        await this.notifyActionFailed(action, error, "fatal");
        return;
      }
      if (action.attempt > MAX_ACTION_RETRIES) {
        await this.recordOutcome(action, { state: "failed", error: message });
        await this.notifyActionFailed(action, error, "exhausted");
        return;
      }
      const delay = backoffMsFor(action.attempt, error);
      const nextAt = new Date(this.nowMs() + delay);
      await this.recordOutcome(action, { state: "pending", nextAt, error: message });
    }
  }

  /** 只扫描活跃 v2 run 补派动作（不领动作）；公开给启动恢复/测试直接对账。 */
  async recoverOnStartup(): Promise<number> {
    if (!this.active) return 0;
    const accounts = await this.listAccounts();
    let recovered = 0;
    for (const account of accounts ?? []) {
      recovered += await this.recoverActiveRuns(String(account));
    }
    return recovered;
  }

  private async recoverActiveRuns(account: string): Promise<number> {
    const nowMs = this.nowMs();
    let enqueued = 0;
    await this.db.withAccount(account, async (client) => {
      // 1) 未发布交付同键恢复：failed 行必须条件 UPDATE 回 pending（enqueue 冲突忽略无效）。
      const deliveries = (
        await client.query(
          `select run_id, version, freeze_seq, archive_state from swarm_delivery
            where account_id=$1 and archive_state <> 'published'
            order by created_at asc`,
          [account],
        )
      ).rows as Array<{
        run_id: string;
        version: number | string;
        freeze_seq: number | string;
        archive_state: string;
      }>;
      for (const delivery of deliveries) {
        const runId = String(delivery.run_id);
        const freezeSeq = Number(delivery.freeze_seq);
        const version = Number(delivery.version);
        const key = `publish:${freezeSeq}`;
        const row = (
          await client.query(
            `select state from swarm_action
              where account_id=$1 and run_id=$2 and key=$3`,
            [account, runId, key],
          )
        ).rows[0] as { state?: string } | undefined;
        if (row?.state) {
          if (["failed", "done", "cancelled"].includes(String(row.state))) {
            const updated = await client.query(
              `update swarm_action
                  set state='pending', attempt=0, next_at=now(), lease_until=null,
                      last_error=null, updated_at=now()
                where account_id=$1 and run_id=$2 and key=$3
                  and state in ('failed','done','cancelled')`,
              [account, runId, key],
            );
            if ((updated.rowCount ?? 0) > 0) enqueued += 1;
          }
        } else {
          const inserted = await enqueueAction(client, {
            account,
            runId,
            key,
            kind: "publish",
            payload: { version, freezeSeq },
          });
          if (inserted) enqueued += 1;
        }
      }
      // 2) 已结束但没入队 turn-end 动作的 dsh_turn：先补终态动作，禁止先补 timestamp advance。
      const endedTurns = (
        await client.query(
          `select t.id, t.run_id, r.plan_version, r.round, r.phase, r.state as run_state
             from dsh_turn t
             join swarm_run r on r.account_id=t.account_id and r.run_id=t.run_id
            where t.account_id=$1 and t.state <> 'running'
              and r.driver_version >= 2
              and r.state not in ('done','partial','unresolved','cancelled','failed')
              and not exists (
                select 1 from swarm_action a
                 where a.account_id=t.account_id and a.run_id=t.run_id
                   and a.key='turn-end:'||t.id::text
              )
            order by t.ended_at asc limit 100`,
          [account],
        )
      ).rows as Array<{
        id: string;
        run_id: string;
        plan_version: number | string;
        round: number | string;
        phase: string;
        run_state: string;
      }>;
      for (const turn of endedTurns) {
        const stage =
          turn.run_state === "finishing"
            ? "finish"
            : turn.run_state === "clarifying" || turn.run_state === "awaiting_confirm"
              ? "plan"
              : turn.phase === "cross"
                ? "cross"
                : "research";
        const inserted = await enqueueAction(client, {
          account,
          runId: String(turn.run_id),
          key: `turn-end:${turn.id}`,
          kind: "advance",
          payload: {
            op: "turn_end",
            turnId: String(turn.id),
            planVersion: Number(turn.plan_version ?? 1),
            round: Number(turn.round ?? 1),
            stage,
          },
          turnId: String(turn.id),
        });
        if (inserted) enqueued += 1;
      }
      if (!this.isLive) return;
      const rows = (
        await client.query(
          `select r.run_id, r.state, r.plan_version, r.round, r.phase,
                  r.finish_reason, r.finish_deadline
             from swarm_run r
            where r.account_id=$1 and r.driver_version >= 2
              and r.state in ('running','near_limit','finishing')
              and not exists (
                select 1 from swarm_action a
                 where a.account_id=r.account_id and a.run_id=r.run_id
                   and a.state in ('pending','leased')
              )
              and not exists (
                select 1 from dsh_turn t
                 where t.account_id=r.account_id and t.run_id=r.run_id
                   and t.ended_at is not null
                   and t.ended_at > now() - interval '5 seconds'
              )
            order by r.updated_at asc
            limit 50
            for update of r skip locked`,
          [account],
        )
      ).rows as Array<{
        run_id: string;
        state: string;
        plan_version: number | string;
        round: number | string;
        phase: string;
        finish_reason: string | null;
        finish_deadline: Date | string | null;
      }>;
      for (const row of rows) {
        const runId = String(row.run_id);
        if (this.isLive!(runId)) continue;
        const planVersion = Number(row.plan_version ?? 0);
        const round = Number(row.round ?? 1);
        const stamp = nowMs;
        if (row.state === "finishing") {
          const deadlineMs = row.finish_deadline
            ? new Date(row.finish_deadline).getTime()
            : 0;
          const overdue = !Number.isFinite(deadlineMs) || deadlineMs <= nowMs;
          if (overdue) {
            const inserted = await enqueueAction(client, {
              account,
              runId,
              key: `recover:finish-timeout:v${planVersion}:r${round}:${stamp}`,
              kind: "finish",
              payload: { timeout: true },
            });
            if (inserted) enqueued += 1;
          } else {
            // 补派 finish；收尾动作执行时会按 finish_deadline 确保 timeout 兜底，
            // 这里不再另插一枚同义动作避免重复。
            const finishInserted = await enqueueAction(client, {
              account,
              runId,
              key: `recover:finish:v${planVersion}:r${round}:${stamp}`,
              kind: "finish",
              payload: {
                planVersion,
                round,
                finishReason: row.finish_reason ?? undefined,
              },
            });
            if (finishInserted) enqueued += 1;
          }
        } else {
          const inserted = await enqueueAction(client, {
            account,
            runId,
            key: `recover:advance:v${planVersion}:r${round}:${stamp}`,
            kind: "advance",
            payload: { planVersion, round, phase: row.phase, gaps: [] },
          });
          if (inserted) enqueued += 1;
        }
      }
    });
    return enqueued;
  }

  private async recordOutcome(
    action: SwarmAction,
    outcome:
      | { state: "done" }
      | { state: "failed"; error: string }
      | { state: "pending"; nextAt: Date; error: string; decrementAttempt?: boolean },
  ): Promise<void> {
    await this.db.withAccount(action.account, async (client) => {
      if (outcome.state === "pending") {
        await client.query(
          `update swarm_action
              set state='pending',
                  attempt=case when $7 then greatest(0, attempt - 1) else attempt end,
                  next_at=$5,
                  lease_until=null,
                  last_error=$6,
                  updated_at=now()
            where account_id=$1 and run_id=$2 and key=$3 and generation=$4
              and state='leased'`,
          [
            action.account,
            action.runId,
            action.key,
            action.generation,
            outcome.nextAt,
            outcome.error,
            Boolean(outcome.decrementAttempt),
          ],
        );
        return;
      }
      await client.query(
        `update swarm_action
            set state=$5,
                lease_until=null,
                last_error=$6,
                updated_at=now()
          where account_id=$1 and run_id=$2 and key=$3 and generation=$4
            and state='leased'`,
        [
          action.account,
          action.runId,
          action.key,
          action.generation,
          outcome.state,
          outcome.state === "failed" ? outcome.error : null,
        ],
      );
    });
  }
}

// ── 费用预留 / 结算（swarm_spend_hold）───────────────────

export type SpendHoldState = "reserved" | "unknown" | "settled" | "released";

export type SpendHold = {
  account: string;
  runId: string;
  requestKey: string;
  reservedCny: number;
  actualCny: number | null;
  state: SpendHoldState;
};

type SpendHoldRow = {
  account_id: string;
  run_id: string;
  request_key: string;
  reserved_cny: number | string;
  actual_cny: number | string | null;
  state: SpendHoldState;
};

const toSpendHold = (row: SpendHoldRow): SpendHold => ({
  account: String(row.account_id),
  runId: String(row.run_id),
  requestKey: String(row.request_key),
  reservedCny: Number(row.reserved_cny),
  actualCny: row.actual_cny === null || row.actual_cny === undefined ? null : Number(row.actual_cny),
  state: row.state,
});

const assertMoney = (value: number, field: string, allowZero = true): number => {
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0))
    throw new ApiFailure("INVALID_INPUT", 400, `${field} 必须是${allowZero ? "非负" : "大于 0 的"}有限数字。`);
  return value;
};

/**
 * 锁 swarm_run 行后检查「已结算 + 在途 reserved + unknown 预留 + 可选收尾预留 + 本次预留」
 * 是否超过 maxCny；按 (account_id, run_id, request_key) 幂等。
 */
export async function reserveSpend(
  client: pg.PoolClient,
  input: {
    account: string;
    runId: string;
    requestKey: string;
    reservedCny: number;
    maxCny: number;
    finishReserveCny?: number;
  },
): Promise<SpendHold> {
  const reservedCny = assertMoney(Number(input.reservedCny), "reservedCny");
  const maxCny = assertMoney(Number(input.maxCny), "maxCny", false);
  const finishReserveCny = assertMoney(Number(input.finishReserveCny ?? 0), "finishReserveCny");

  const run = (
    await client.query(
      "select run_id from swarm_run where account_id=$1 and run_id=$2 for update",
      [input.account, input.runId],
    )
  ).rows[0];
  if (!run) throw new ApiFailure("RUN_NOT_FOUND", 404, "这次群研不存在。");

  const existing = (
    await client.query(
      `select * from swarm_spend_hold
        where account_id=$1 and run_id=$2 and request_key=$3
        for update`,
      [input.account, input.runId, input.requestKey],
    )
  ).rows[0] as SpendHoldRow | undefined;
  if (existing) return toSpendHold(existing);

  const summary = (
    await client.query(
      `select greatest(
                coalesce((select sum(cost_cny) from usage_record where run_id=$2), 0),
                coalesce((
                  select sum(
                    case
                      when state='settled' then coalesce(actual_cny, reserved_cny)
                      when state in ('reserved','unknown') then reserved_cny
                      else 0
                    end)
                   from swarm_spend_hold
                  where account_id=$1 and run_id=$2
                ), 0)
              )::text as committed_cny`,
      [input.account, input.runId],
    )
  ).rows[0] as { committed_cny?: string | number } | undefined;
  const committedCny = Number(summary?.committed_cny ?? 0);
  const total = committedCny + finishReserveCny + reservedCny;
  if (total > maxCny + 1e-9) {
    throw new ApiFailure(
      "BUDGET_EXCEEDED",
      402,
      `本次群研预算不足：已用和在途 ¥${committedCny}，本次需预留 ¥${reservedCny}，上限 ¥${maxCny}。`,
      {
        maxCny,
        committedCny,
        finishReserveCny,
        requestedCny: reservedCny,
        remainingCny: Math.max(0, maxCny - committedCny - finishReserveCny),
      },
    );
  }

  const inserted = (
    await client.query(
      `insert into swarm_spend_hold(account_id,run_id,request_key,reserved_cny,state)
       values($1,$2,$3,$4,'reserved')
       on conflict (account_id, run_id, request_key) do nothing
       returning *`,
      [input.account, input.runId, input.requestKey, reservedCny],
    )
  ).rows[0] as SpendHoldRow | undefined;
  if (inserted) return toSpendHold(inserted);
  const concurrent = (
    await client.query(
      "select * from swarm_spend_hold where account_id=$1 and run_id=$2 and request_key=$3",
      [input.account, input.runId, input.requestKey],
    )
  ).rows[0] as SpendHoldRow;
  return toSpendHold(concurrent);
}

/** 结算：已知写 settled + actual_cny；未知写 unknown 且 actual_cny=null（绝不记 0）。 */
export async function settleSpend(
  client: pg.PoolClient,
  input: {
    account: string;
    runId: string;
    requestKey: string;
    actualCny?: number;
    known: boolean;
  },
): Promise<SpendHold> {
  const known = Boolean(input.known);
  let actualCny: number | null = null;
  if (known) {
    actualCny = assertMoney(Number(input.actualCny), "actualCny");
  }
  const row = (
    await client.query(
      `update swarm_spend_hold
          set state=$4,
              actual_cny=$5,
              updated_at=now()
        where account_id=$1 and run_id=$2 and request_key=$3
        returning *`,
      [
        input.account,
        input.runId,
        input.requestKey,
        known ? "settled" : "unknown",
        actualCny,
      ],
    )
  ).rows[0] as SpendHoldRow | undefined;
  if (!row) throw new ApiFailure("SPEND_HOLD_NOT_FOUND", 404, "找不到这笔费用预留。");
  return toSpendHold(row);
}

/** 失败且未扣费时释放预留。 */
export async function releaseSpend(
  client: pg.PoolClient,
  input: { account: string; runId: string; requestKey: string },
): Promise<SpendHold> {
  const row = (
    await client.query(
      `update swarm_spend_hold
          set state='released',
              actual_cny=null,
              updated_at=now()
        where account_id=$1 and run_id=$2 and request_key=$3
        returning *`,
      [input.account, input.runId, input.requestKey],
    )
  ).rows[0] as SpendHoldRow | undefined;
  if (!row) throw new ApiFailure("SPEND_HOLD_NOT_FOUND", 404, "找不到这笔费用预留。");
  return toSpendHold(row);
}

// ── 软水位 ────────────────────────────────────────────────

export type SoftWatermarkReason = "rounds" | "time" | "cost";

export type SoftWatermarkResult = {
  reached: boolean;
  reason: SoftWatermarkReason | null;
  remaining: {
    rounds: number;
    ms: number;
    cny: number;
  };
};

/**
 * 时间、可用研究轮次或费用任一到软水位（默认 80%）即 reached。
 * finishReserveMs 从总时长里扣除（收尾预留），轮次是否到了完整轮边界由调用方判断。
 */
export function evaluateSoftWatermark(input: {
  usedRounds: number;
  limitRounds: number;
  activeMs: number;
  limitMinutes: number;
  spentCny: number;
  maxCny: number;
  finishReserveMs?: number;
  softRatio?: number;
}): SoftWatermarkResult {
  const softRatio = input.softRatio ?? 0.8;
  const totalMs = Math.max(0, Number(input.limitMinutes) * 60_000);
  const finishReserveMs = Math.max(0, Number(input.finishReserveMs ?? 0));
  const effectiveMs = Math.max(0, totalMs - finishReserveMs);
  const remaining = {
    rounds: Math.max(0, Number(input.limitRounds) - Number(input.usedRounds)),
    ms: Math.max(0, effectiveMs - Number(input.activeMs)),
    cny: Math.max(0, Number(input.maxCny) - Number(input.spentCny)),
  };
  let reason: SoftWatermarkReason | null = null;
  if (Number(input.limitRounds) > 0 && Number(input.usedRounds) >= Number(input.limitRounds) * softRatio) {
    reason = "rounds";
  } else if (Number(input.limitMinutes) > 0 && Number(input.activeMs) >= effectiveMs * softRatio) {
    reason = "time";
  } else if (Number(input.maxCny) > 0 && Number(input.spentCny) >= Number(input.maxCny) * softRatio) {
    reason = "cost";
  }
  return {
    reached: reason !== null,
    reason,
    remaining,
  };
}

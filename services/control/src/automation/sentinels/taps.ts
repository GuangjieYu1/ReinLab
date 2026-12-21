import type pg from "pg";
import type { Database } from "../../db/database";
import { CasStore, registerCasFile } from "../trace/cas";
import type { TapCapture } from "../engine/engine";

export type TapTask = {
  accountId: string;
  runId: string;
  capture: TapCapture;
};

export class SideTapWriter {
  private queue: TapTask[] = [];
  private running = false;
  private waiters: Array<() => void> = [];
  private readonly casFor: (accountId: string) => CasStore;

  constructor(
    private readonly deps: {
      db: Database;
      kernelHome?: string;
      maxQueue?: number;
      logger?: (entry: Record<string, unknown>) => void;
    },
  ) {
    this.casFor = (accountId: string) => {
      if (!deps.kernelHome)
        throw new Error("AUTOMATION_CAS_UNAVAILABLE");
      return new CasStore(deps.kernelHome, accountId);
    };
  }

  enqueue(task: TapTask): void {
    const maxQueue = this.deps.maxQueue ?? 64;
    if (this.queue.length >= maxQueue) {
      // 队满：不阻塞主干，立即记 partial 与 droppedRows。
      void this.markDropped(task, "partial");
      return;
    }
    this.queue.push(task);
    this.kick();
  }

  private async markDropped(task: TapTask, state: "partial" | "failed"): Promise<void> {
    try {
      await this.deps.db.withAccount(task.accountId, async (client) => {
        await client.query(
          `update auto_tap set state=$4, dropped_rows=greatest(dropped_rows,$5)
            where account_id=$1 and run_id=$2 and node_id=$3 and tap_id=$6`,
          [
            task.accountId,
            task.runId,
            task.capture.nodeId,
            state,
            task.capture.rows.length,
            task.capture.tapId,
          ],
        );
      });
    } catch {
      /* Tap 失败不影响报警 */
    }
  }

  private kick(): void {
    if (this.running) return;
    this.running = true;
    void (async () => {
      while (this.queue.length) {
        const task = this.queue.shift()!;
        await this.process(task).catch(() => undefined);
      }
    })().finally(() => {
      this.running = false;
      if (this.queue.length) this.kick();
      else {
        const pending = this.waiters.splice(0);
        for (const resolve of pending) resolve();
      }
    });
  }

  private async process(task: TapTask): Promise<void> {
    const { accountId, runId, capture } = task;
    try {
      const cas = this.casFor(accountId);
      const chunkSize = 400;
      const chunks: { hash: string; rows: number; bytes: number }[] = [];
      for (let i = 0; i < capture.rows.length; i += chunkSize) {
        const slice = capture.rows.slice(i, i + chunkSize);
        const written = await cas.putJson({ v: 1, rows: slice });
        chunks.push({ hash: written.hash, rows: slice.length, bytes: written.bytes });
      }
      const manifest = {
        v: 1,
        runId,
        nodeId: capture.nodeId,
        tapId: capture.tapId,
        at: capture.at,
        columns: capture.columns,
        chunks: chunks.map(({ hash, rows }) => ({ hash, rows })),
        totalRows: capture.rows.length,
        droppedRows: 0,
        state: "ready",
      };
      const manifestWritten = await cas.putJson(manifest);
      await this.deps.db.withAccount(accountId, async (client) => {
        const existing = await client.query(
          `select 1 from auto_tap where account_id=$1 and run_id=$2 and node_id=$3 and tap_id=$4`,
          [accountId, runId, capture.nodeId, capture.tapId],
        );
        if (!existing.rowCount) return;
        await client.query(
          `update auto_tap set state='ready', manifest_cas=$5, dropped_rows=0
            where account_id=$1 and run_id=$2 and node_id=$3 and tap_id=$4`,
          [accountId, runId, capture.nodeId, capture.tapId, manifestWritten.hash],
        );
        await registerCasFile(
          client,
          accountId,
          manifestWritten,
          {
            ownerType: "tap",
            ownerId: runId,
            slot: `${capture.nodeId}:${capture.tapId}:manifest`,
            expiresAt: capture.expiredAt,
          },
        );
        for (let i = 0; i < chunks.length; i += 1) {
          const chunk = chunks[i]!;
          await registerCasFile(
            client,
            accountId,
            {
              hash: chunk.hash,
              bytes: chunk.bytes,
              path: cas.pathFor(chunk.hash),
            },
            {
              ownerType: "tap",
              ownerId: runId,
              slot: `${capture.nodeId}:${capture.tapId}:chunk:${i}`,
              expiresAt: capture.expiredAt,
            },
          );
        }
      });
    } catch (error) {
      this.deps.logger?.({
        code: "TAP_WRITE_FAILED",
        runId,
        nodeId: capture.nodeId,
        tapId: capture.tapId,
        message: String((error as Error)?.message ?? error).slice(0, 200),
      });
      await this.markDropped(task, "failed");
    }
  }

  idle(): Promise<void> {
    if (!this.running && !this.queue.length) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  stop(): void {
    this.queue = [];
  }
}

export async function enqueueTapCaptures(
  writer: SideTapWriter,
  accountId: string,
  runId: string,
  captures: TapCapture[],
): Promise<void> {
  for (const capture of captures) writer.enqueue({ accountId, runId, capture });
}

export async function tapRowForDb(
  client: pg.PoolClient,
  accountId: string,
  runId: string,
  capture: TapCapture,
): Promise<void> {
  await client.query(
    `insert into auto_tap(account_id,run_id,node_id,tap_id,state,manifest_cas,dropped_rows,expires_at)
     values($1,$2,$3,$4,'queued',null,0,$5)
     on conflict(account_id,run_id,node_id,tap_id) do update
       set expires_at=excluded.expires_at`,
    [accountId, runId, capture.nodeId, capture.tapId, capture.expiredAt],
  );
}

import { createHash, randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import { ApiFailure } from "../../api/errors";
import { canonicalJson, LOWER_SHA256_RE } from "../common";

export const CAS_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

export type CasPutResult = { hash: string; bytes: number; path: string };

export class CasStore {
  constructor(
    private readonly kernelHome: string,
    private readonly accountId: string,
  ) {
    if (!kernelHome) throw new ApiFailure("CAS_UNAVAILABLE", 503, "缺少 CAS 存储根。");
  }

  pathFor(hash: string): string {
    if (!LOWER_SHA256_RE.test(hash))
      throw new ApiFailure("INVALID_INPUT", 400, "CAS 摘要必须是 64 位小写十六进制。");
    return path.join(
      this.kernelHome,
      "automation",
      this.accountId,
      "cas",
      hash.slice(0, 2),
      `${hash}.gz`,
    );
  }

  async putBytes(bytes: Buffer): Promise<CasPutResult> {
    const hash = createHash("sha256").update(bytes).digest("hex");
    const target = this.pathFor(hash);
    const existing = await stat(target).catch(() => null);
    if (existing && existing.isFile() && existing.size > 0)
      return { hash, bytes: bytes.length, path: target };
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const gz = gzipSync(bytes);
    try {
      await writeFile(temp, gz, { mode: 0o600 });
      const verify = await readFile(temp);
      const out = gunzipSync(verify, { maxOutputLength: CAS_MAX_DECOMPRESSED_BYTES });
      const check = createHash("sha256").update(out).digest("hex");
      if (check !== hash) throw new ApiFailure("CAS_CORRUPTED", 503, "CAS 写入校验失败。");
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      if (error instanceof ApiFailure) throw error;
      throw new ApiFailure("CAS_WRITE_FAILED", 503, "CAS 写入失败。");
    }
    return { hash, bytes: bytes.length, path: target };
  }

  async putJson(value: unknown): Promise<CasPutResult> {
    return this.putBytes(Buffer.from(canonicalJson(value), "utf8"));
  }

  async putRawText(text: string): Promise<CasPutResult> {
    return this.putBytes(Buffer.from(text, "utf8"));
  }

  async getBytes(hash: string, maxBytes = CAS_MAX_DECOMPRESSED_BYTES): Promise<Buffer> {
    const target = this.pathFor(hash);
    let compressed: Buffer;
    try {
      compressed = await readFile(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT")
        throw new ApiFailure("CAS_NOT_FOUND", 404, "CAS 对象不存在或已过期。");
      throw new ApiFailure("CAS_READ_FAILED", 503, "CAS 读取失败。");
    }
    let bytes: Buffer;
    try {
      bytes = gunzipSync(compressed, { maxOutputLength: maxBytes });
    } catch {
      throw new ApiFailure("CAS_CORRUPTED", 503, "CAS 解压失败或超过大小限制。");
    }
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== hash) throw new ApiFailure("CAS_CORRUPTED", 503, "CAS 摘要校验失败。");
    return bytes;
  }

  async getJson<T = unknown>(hash: string, maxBytes = CAS_MAX_DECOMPRESSED_BYTES): Promise<T> {
    const bytes = await this.getBytes(hash, maxBytes);
    try {
      return JSON.parse(bytes.toString("utf8")) as T;
    } catch {
      throw new ApiFailure("CAS_CORRUPTED", 503, "CAS JSON 解析失败。");
    }
  }

  async has(hash: string): Promise<boolean> {
    return Boolean((await stat(this.pathFor(hash)).catch(() => null))?.isFile());
  }
}

export async function registerCasObject(
  client: pg.PoolClient,
  accountId: string,
  hash: string,
  bytes: number,
): Promise<void> {
  await client.query(
    `insert into auto_cas_object(account_id,hash,bytes,state)
     values($1,$2,$3,'ready') on conflict(account_id,hash) do update set bytes=greatest(auto_cas_object.bytes,excluded.bytes)`,
    [accountId, hash, bytes],
  );
}

export async function registerCasRef(
  client: pg.PoolClient,
  accountId: string,
  ownerType: "run" | "node" | "replay" | "program" | "cohort" | "tap",
  ownerId: string,
  slot: string,
  hash: string,
  options: { expiresAt?: string | null; pinned?: boolean } = {},
): Promise<void> {
  await client.query(
    `insert into auto_cas_ref(account_id,owner_type,owner_id,slot,hash,expires_at,pinned)
     values($1,$2,$3,$4,$5,$6,$7)
     on conflict(account_id,owner_type,owner_id,slot,hash)
     do update set expires_at=excluded.expires_at,pinned=excluded.pinned`,
    [
      accountId,
      ownerType,
      ownerId,
      slot,
      hash,
      options.expiresAt ?? null,
      options.pinned ?? false,
    ],
  );
}

export async function registerCasFile(
  client: pg.PoolClient,
  accountId: string,
  written: CasPutResult,
  ref?: {
    ownerType: "run" | "node" | "replay" | "program" | "cohort" | "tap";
    ownerId: string;
    slot: string;
    expiresAt?: string | null;
    pinned?: boolean;
  },
): Promise<void> {
  await registerCasObject(client, accountId, written.hash, written.bytes);
  if (ref)
    await registerCasRef(
      client,
      accountId,
      ref.ownerType,
      ref.ownerId,
      ref.slot,
      written.hash,
      { expiresAt: ref.expiresAt ?? null, pinned: ref.pinned ?? false },
    );
}

import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ensureSigningKey } from "../mcp/token";
import { z } from "zod";
import { canonical } from "../api/context";
import { ApiFailure } from "../api/errors";

const uuid = z.string().uuid();
/**
 * Kernel scope token: identity and access range only. It carries no budget,
 * catalog or capability-digest state, so nothing here can gate a model call.
 */
export const KernelClaims = z
  .object({
    v: z.literal(1),
    iss: z.literal("reinlab-control"),
    aud: z.literal("reinlab-kernel"),
    account: uuid,
    dossier: uuid,
    run: uuid,
    /** 可选的成员作用域：run token 本身只标识 (account, dossier, run)，成员令牌额外带这一组。 */
    member: z.string().trim().min(1).max(120).optional(),
    role: z.string().trim().min(1).max(40).optional(),
    routeId: z.string().trim().min(1).max(120).nullable().optional(),
    taskId: z.string().trim().min(1).max(120).nullable().optional(),
    sessionId: z.string().trim().min(1).max(200).nullable().optional(),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
  })
  .strict()
  .refine((claims) => claims.exp > claims.iat && claims.exp - claims.iat <= 7200)
  .refine((claims) => (claims.member === undefined) === (claims.role === undefined));
export type KernelClaims = z.infer<typeof KernelClaims>;
export type KernelIdentity = Pick<KernelClaims, "account" | "dossier" | "run">;
export type KernelMemberScope = {
  member: string;
  role: string;
  routeId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
};
export type KernelScopedIdentity = KernelIdentity & Partial<KernelMemberScope>;

const header = Buffer.from('{"alg":"EdDSA","typ":"rlker1"}').toString(
  "base64url",
);
const invalid = () =>
  new ApiFailure("KERNEL_TOKEN_INVALID", 401, "运行令牌缺失或无效。");
const decode = (text: string) => {
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) throw invalid();
  return bytes;
};

/** Ed25519 scope signer shared by the kernel launch and the model endpoint. */
export class KernelAuth {
  readonly publicKey: KeyObject;
  constructor(private readonly privateKey: KeyObject) {
    if (
      privateKey.type !== "private" ||
      privateKey.asymmetricKeyType !== "ed25519"
    )
      throw invalid();
    this.publicKey = createPublicKey(privateKey);
  }
  issue(identity: KernelScopedIdentity, now: number, ttl = 7200): string {
    const scoped = Object.fromEntries(
      Object.entries(identity).filter(([, value]) => value !== undefined),
    );
    const claims = KernelClaims.parse({
      ...scoped,
      v: 1,
      iss: "reinlab-control",
      aud: "reinlab-kernel",
      iat: now,
      exp: now + ttl,
    });
    const message =
      header + "." + Buffer.from(canonical(claims)).toString("base64url");
    return (
      message +
      "." +
      sign(null, Buffer.from(message), this.privateKey).toString("base64url")
    );
  }
  /** 签发可选的成员作用域令牌：把成员、角色与路线绑定到同一 (account, dossier, run)。 */
  issueMember(
    identity: KernelIdentity,
    scope: KernelMemberScope,
    now: number,
    ttl = 7200,
  ): string {
    return this.issue({ ...identity, ...scope }, now, ttl);
  }
  hasMemberScope(claims: KernelClaims): claims is KernelClaims & { member: string; role: string } {
    return typeof claims.member === "string" && typeof claims.role === "string";
  }
  verify(raw: unknown, now: number): KernelClaims {
    try {
      if (
        this.publicKey.asymmetricKeyType !== "ed25519" ||
        typeof raw !== "string" ||
        raw.length === 0 ||
        raw.length > 4096
      )
        throw invalid();
      const parts = raw.split(".");
      if (
        parts.length !== 3 ||
        parts[0] !== header ||
        !verify(
          null,
          Buffer.from(parts[0] + "." + parts[1]),
          this.publicKey,
          decode(parts[2]),
        )
      )
        throw invalid();
      const claims = KernelClaims.parse(JSON.parse(decode(parts[1]).toString()));
      if (claims.exp <= now || claims.iat > now) throw invalid();
      return claims;
    } catch {
      throw invalid();
    }
  }
}

/**
 * Load (or create) the kernel scope key. The file lives under the same
 * protected directory as the capability key and never leaves the host.
 */
export async function ensureKernelAuth(file: string): Promise<KernelAuth> {
  if (!path.isAbsolute(file)) throw invalid();
  // Reuses the reviewed key-file creation and permission checks.
  await ensureSigningKey(file);
  const pem = await readFile(file);
  try {
    return new KernelAuth(createPrivateKey(pem));
  } finally {
    pem.fill(0);
  }
}

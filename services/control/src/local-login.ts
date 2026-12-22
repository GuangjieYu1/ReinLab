import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readRuntimeConfiguration } from './configuration';

export const LocalUsername = z.string().min(1).max(64).regex(/^[\p{L}\p{N}_.-]+$/u);
export const LocalLoginAlias = z.object({
  username: LocalUsername,
  email: z.string().email().max(320),
  accountId: z.string().uuid(),
}).strict();
export const LocalLoginAliases = z.array(LocalLoginAlias);
export type LocalLoginAliasEntry = z.infer<typeof LocalLoginAlias>;

export function readLocalLoginAlias(file: string): LocalLoginAliasEntry | undefined {
  try { lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw Error('LOCAL_LOGIN_ALIAS_UNAVAILABLE');
  }
  const config = readRuntimeConfiguration(file);
  const parsed = LocalLoginAlias.safeParse({
    username: config.USERNAME, email: config.AUTH_EMAIL, accountId: config.ACCOUNT_ID,
  });
  if (!parsed.success) throw Error('LOCAL_LOGIN_ALIAS_INVALID');
  return parsed.data;
}

/** 读取本机多账号用户名映射：优先读 login-aliases.json，兼容合并单账号 login-alias.env。 */
export function readLocalLoginAliases(stateDir: string): LocalLoginAliasEntry[] | undefined {
  const byUsername = new Map<string, LocalLoginAliasEntry>();
  const jsonFile = path.join(stateDir, 'login-aliases.json');
  try {
    const stat = lstatSync(jsonFile);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('LOCAL_LOGIN_ALIAS_UNAVAILABLE');
    const raw = JSON.parse(readFileSync(jsonFile, 'utf8'));
    const parsed = LocalLoginAliases.safeParse(raw);
    if (!parsed.success) throw Error('LOCAL_LOGIN_ALIAS_INVALID');
    for (const entry of parsed.data) {
      byUsername.set(entry.username, entry);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const single = readLocalLoginAlias(path.join(stateDir, 'login-alias.env'));
  if (single && !byUsername.has(single.username)) {
    byUsername.set(single.username, single);
  }
  return byUsername.size > 0 ? [...byUsername.values()] : undefined;
}

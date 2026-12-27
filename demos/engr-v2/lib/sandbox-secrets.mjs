// Project-scoped local secrets store (~/.config/reinlab/projects/<pid>.env, mode 0600).
// Security baseline (AGENTS.md): secrets NEVER enter git repos, logs, chat, URLs, or API responses.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SECRETS_ROOT = path.join(os.homedir(), '.config', 'reinlab', 'projects');
const KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

function assertSafeProjectId(pid) {
  const clean = String(pid || '').trim();
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(clean)) {
    throw new Error(`非法项目 ID: ${clean}`);
  }
  return clean;
}

export function projectSecretsFilePath(pid) {
  const clean = assertSafeProjectId(pid);
  return path.join(SECRETS_ROOT, `${clean}.env`);
}

function ensureSecretsDir() {
  fs.mkdirSync(SECRETS_ROOT, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(SECRETS_ROOT, 0o700); } catch {}
}

function assertNotSymlink(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝读写符号链接凭据文件: ${filePath}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

export function parseDotEnvStrict(raw) {
  const map = new Map();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(?:export\s+)?([A-Z][A-Z0-9_]{0,63})\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    map.set(key, val);
  }
  return map;
}

function formatDotEnvValue(val) {
  const s = String(val ?? '');
  if (!s) return '';
  if (/[\s#"'\n\r\\]/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
  }
  return s;
}

function writeFileAtomic0600(filePath, content) {
  ensureSecretsDir();
  assertNotSymlink(filePath);
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

export function readProjectSecretsMap(pid) {
  const filePath = projectSecretsFilePath(pid);
  assertNotSymlink(filePath);
  if (!fs.existsSync(filePath)) return new Map();
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseDotEnvStrict(raw);
}

/**
 * Ensure ~/.config/reinlab/projects/<pid>.env exists and contains placeholder lines
 * for every declared requiredSecret (never overwriting existing non-empty values).
 */
export function ensureProjectSecretsTemplate(pid, requiredSecrets = []) {
  const filePath = projectSecretsFilePath(pid);
  ensureSecretsDir();
  assertNotSymlink(filePath);
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const parsed = parseDotEnvStrict(existing);
  const decls = Array.isArray(requiredSecrets) ? requiredSecrets : [];

  const toAppend = [];
  for (const item of decls) {
    const key = String(item?.key || '').trim().toUpperCase();
    if (!KEY_RE.test(key)) continue;
    if (parsed.has(key)) continue;
    const label = String(item?.label || key).replace(/[\r\n]+/g, ' ').trim();
    const reqTag = item?.required ? '必填' : '可选';
    const hint = item?.hint ? ` · ${String(item.hint).replace(/[\r\n]+/g, ' ').trim()}` : '';
    toAppend.push(`# [${reqTag}] ${label}${hint}\n${key}=`);
  }

  if (!fs.existsSync(filePath)) {
    const header = [
      `# ReinLab ENGR 项目沙箱本地凭据文件 (${assertSafeProjectId(pid)})`,
      '# 仅保存在本机 ~/.config/reinlab/projects/ (chmod 600)，绝不进入 Git 仓库、日志或聊天。',
      '# 填完保存后回到 04 验收页点击「↻ 重检并启动沙箱」即可。',
      '',
    ].join('\n');
    writeFileAtomic0600(filePath, `${header}${toAppend.join('\n\n')}\n`);
  } else if (toAppend.length > 0) {
    const sep = existing.endsWith('\n') ? '\n' : '\n\n';
    writeFileAtomic0600(filePath, `${existing}${sep}${toAppend.join('\n\n')}\n`);
  }
  return filePath;
}

/**
 * Update selected secret keys atomically without exposing any values in return payload.
 */
export function updateProjectSecrets(pid, updates = {}, requiredSecrets = []) {
  const filePath = ensureProjectSecretsTemplate(pid, requiredSecrets);
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const declaredKeys = new Set((requiredSecrets || []).map((s) => String(s?.key || '').trim().toUpperCase()).filter((k) => KEY_RE.test(k)));

  const cleanUpdates = new Map();
  for (const [k, v] of Object.entries(updates || {})) {
    const key = String(k || '').trim().toUpperCase();
    if (!KEY_RE.test(key)) continue;
    if (declaredKeys.size > 0 && !declaredKeys.has(key)) continue;
    const val = String(v ?? '').trim();
    // Skip masked placeholder so saving partial form doesn't clobber existing secret
    if (val === '••••••' || val === '********') continue;
    cleanUpdates.set(key, val);
  }

  if (cleanUpdates.size > 0) {
    const lines = existing.split(/\r?\n/);
    const written = new Set();
    const nextLines = lines.map((line) => {
      const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]{0,63})\s*=/);
      if (m && cleanUpdates.has(m[1])) {
        written.add(m[1]);
        return `${m[1]}=${formatDotEnvValue(cleanUpdates.get(m[1]))}`;
      }
      return line;
    });
    for (const [key, val] of cleanUpdates.entries()) {
      if (!written.has(key)) {
        nextLines.push(`${key}=${formatDotEnvValue(val)}`);
      }
    }
    writeFileAtomic0600(filePath, `${nextLines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`);
  }

  return getProjectSecretsStatus(pid, requiredSecrets);
}

/**
 * Public status (safe for API/UI): NEVER includes actual secret values!
 */
export function getProjectSecretsStatus(pid, requiredSecrets = []) {
  const filePath = projectSecretsFilePath(pid);
  const map = readProjectSecretsMap(pid);
  const decls = Array.isArray(requiredSecrets) ? requiredSecrets : [];
  const items = [];
  const seen = new Set();

  for (const item of decls) {
    const key = String(item?.key || '').trim().toUpperCase();
    if (!KEY_RE.test(key) || seen.has(key)) continue;
    seen.add(key);
    const val = map.get(key) || '';
    items.push({
      key,
      label: String(item?.label || key),
      kind: String(item?.kind || (/pass|secret|key|token|url|dsn/i.test(key) ? 'secret' : 'account')),
      required: item?.required !== false,
      hint: String(item?.hint || item?.defaultHint || ''),
      services: Array.isArray(item?.services) ? item.services : [],
      configured: Boolean(val.trim()),
    });
  }

  const missingKeys = items.filter((i) => i.required && !i.configured).map((i) => i.key);
  return {
    filePath,
    exists: fs.existsSync(filePath),
    ready: missingKeys.length === 0,
    missingKeys,
    configuredCount: items.filter((i) => i.configured).length,
    totalCount: items.length,
    items,
  };
}

/**
 * Open ~/.config/reinlab/projects/<pid>.env in the local macOS default editor (TextEdit / VSCode).
 */
export async function openProjectSecretsFile(pid, requiredSecrets = []) {
  const filePath = ensureProjectSecretsTemplate(pid, requiredSecrets);
  return new Promise((resolve) => {
    const child = spawn('/usr/bin/open', ['-t', filePath], { stdio: 'ignore', detached: true });
    child.on('error', () => {
      const fb = spawn('/usr/bin/open', [filePath], { stdio: 'ignore', detached: true });
      fb.on('error', (err) => resolve({ ok: false, filePath, error: String(err?.message || err) }));
      fb.unref();
      resolve({ ok: true, filePath });
    });
    child.unref();
    resolve({ ok: true, filePath });
  });
}

/**
 * Return raw secret values ONLY for in-memory scrubbing & subprocess injection.
 */
export function loadProjectSecretsForRuntime(pid, requiredSecrets = []) {
  const map = readProjectSecretsMap(pid);
  const env = {};
  const secretValues = [];
  const allowed = requiredSecrets?.length
    ? new Set(requiredSecrets.map((s) => String(s?.key || '').trim().toUpperCase()).filter((k) => KEY_RE.test(k)))
    : null;
  for (const [k, v] of map.entries()) {
    if (!v) continue;
    if (allowed && !allowed.has(k)) continue;
    env[k] = v;
    if (v.length >= 4) secretValues.push(v);
  }
  return { env, secretValues, filePath: projectSecretsFilePath(pid) };
}

/**
 * Resolve login credentials ONLY in process memory for same-origin auto-login form fill.
 * NEVER log, persist, or forward these values to LLM prompts.
 */
export function resolveAutoLoginCredentials(pid, requiredSecrets = []) {
  const map = readProjectSecretsMap(pid);
  const candidatePairs = [
    ['ADMIN_USERNAME', 'ADMIN_PASSWORD'],
    ['ADMIN_USER', 'ADMIN_PASS'],
    ['TEST_USERNAME', 'TEST_PASSWORD'],
    ['TEST_USER', 'TEST_PASS'],
    ['LOGIN_USERNAME', 'LOGIN_PASSWORD'],
    ['LOGIN_USER', 'LOGIN_PASS'],
    ['APP_USERNAME', 'APP_PASSWORD'],
    ['USERNAME', 'PASSWORD'],
  ];
  for (const [uk, pk] of candidatePairs) {
    const u = String(map.get(uk) || '').trim();
    const p = String(map.get(pk) || '').trim();
    if (u && p) {
      return { available: true, username: u, password: p, usernameKey: uk, passwordKey: pk };
    }
  }
  // Fallback: match declared requiredSecrets with kind='account' + password-like key
  const decls = Array.isArray(requiredSecrets) ? requiredSecrets : [];
  const uDecl = decls.find((s) => /USER|ACCOUNT|LOGIN|PHONE|EMAIL/i.test(String(s?.key || '')) && !/PASS|SECRET|TOKEN/i.test(String(s?.key || '')));
  const pDecl = decls.find((s) => /PASS|PWD/i.test(String(s?.key || '')));
  if (uDecl && pDecl) {
    const uk = String(uDecl.key).toUpperCase();
    const pk = String(pDecl.key).toUpperCase();
    const u = String(map.get(uk) || '').trim();
    const p = String(map.get(pk) || '').trim();
    if (u && p) {
      return { available: true, username: u, password: p, usernameKey: uk, passwordKey: pk };
    }
  }
  return {
    available: false,
    username: '',
    password: '',
    usernameKey: uDecl?.key || 'ADMIN_USERNAME',
    passwordKey: pDecl?.key || 'ADMIN_PASSWORD',
  };
}

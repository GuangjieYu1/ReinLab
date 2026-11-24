#!/usr/bin/env node
// MCP 桥：让 Agy（Antigravity）通过工具直接调用 Codex 和 DSH，不需要手动切换 harness。
// 挂在 ~/.gemini/config/mcp_config.json 的 mcpServers.reinlab-harness。
// 协议：MCP stdio（换行分隔的 JSON-RPC 2.0）。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fileURLToPath } from 'node:url';

const CODEX_BIN =
  process.env.CODEX_BIN ?? '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const CODEX_DEFAULT_MODEL = process.env.CODEX_DEFAULT_MODEL ?? 'gpt-6.2-astra';
const CODEX_DEFAULT_EFFORT = process.env.CODEX_DEFAULT_EFFORT ?? 'medium';
const DSH_APP = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const DSH_CLI =
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js';
const DSH_MODEL_PATCH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dsh-model-patch.yml');
const LOG_DIR = path.join(os.tmpdir(), 'reinlab-harness-bridge');
const VERSION = '0.1.0';

const tools = [
  {
    name: 'codex_task',
    description:
      '把一段任务交给 Codex 非交互执行（codex exec），返回它的最后一条回复。适合设计、PRD、代码审查、方案讨论。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '交给 Codex 的完整任务说明' },
        cwd: { type: 'string', description: '工作目录，默认当前目录' },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Codex 的命令沙箱，默认 workspace-write',
        },
        model: { type: 'string', description: '可选模型覆盖，默认用 ~/.codex/config.toml' },
        timeout_minutes: { type: 'number', description: '超时分钟数，默认 20' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'dsh_task',
    description:
      '把一段任务交给 DSH（DeepSeek V4.1）非交互执行（dsh headless），返回它的最终回复。适合实现、测试、改代码。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '交给 DSH 的完整任务说明（PRD、验收点、要改的文件）' },
        cwd: { type: 'string', description: '工作目录，默认当前目录' },
        permission_mode: {
          type: 'string',
          description: '权限预设，默认 workspace-write',
        },
        timeout_minutes: { type: 'number', description: '超时分钟数，默认 30' },
      },
      required: ['prompt'],
    },
  },
];

function run(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n启动失败：${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function writeLog(name, prompt, result) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const file = path.join(LOG_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}.log`);
  fs.writeFileSync(
    file,
    [
      `# ${name}  ${new Date().toISOString()}`,
      '',
      '## 任务',
      prompt,
      '',
      `## 退出码 ${result.code}`,
      '',
      '## stdout',
      result.stdout,
      '',
      '## stderr',
      result.stderr,
    ].join('\n'),
  );
  return file;
}

const tail = (s, n = 3000) => (s.length <= n ? s : `…${s.slice(-n)}`);

async function callTool(name, a) {
  const cwd = a.cwd ? path.resolve(a.cwd) : process.cwd();
  const timeoutMs = Math.max(1, a.timeout_minutes ?? (name === 'dsh_task' ? 30 : 20)) * 60_000;
  if (!fs.existsSync(cwd)) throw new Error(`工作目录不存在：${cwd}`);

  if (name === 'codex_task') {
    const lastFile = path.join(os.tmpdir(), `codex-last-${process.pid}-${Date.now()}.txt`);
    const model = a.model ?? CODEX_DEFAULT_MODEL;
    const args = [
      'exec',
      '--skip-git-repo-check',
      '-C',
      cwd,
      '-s',
      a.sandbox ?? 'workspace-write',
      '-m',
      model,
      '-c',
      `model_reasoning_effort="${CODEX_DEFAULT_EFFORT}"`,
      '-o',
      lastFile,
      a.prompt,
    ];
    const result = await run(CODEX_BIN, args, { cwd, timeoutMs });
    const last = fs.existsSync(lastFile) ? fs.readFileSync(lastFile, 'utf8').trim() : '';
    fs.rmSync(lastFile, { force: true });
    const log = writeLog('codex', a.prompt, result);
    const text = last || tail(result.stdout, 4000) || '(Codex 没有输出)';
    return {
      isError: result.code !== 0,
      text: result.code === 0 ? `${text}\n\n（日志 ${log}）` : `Codex 退出码 ${result.code}\n\n${text}\n\n${tail(result.stderr, 2000)}\n\n（日志 ${log}）`,
    };
  }

  if (name === 'dsh_task') {
    const args = [
      DSH_CLI,
      '--profile',
      'headless',
      ...(fs.existsSync(DSH_MODEL_PATCH) ? ['--patch', DSH_MODEL_PATCH] : []),
      '--permission-mode',
      a.permission_mode ?? 'workspace-write',
      '--approval-policy',
      'never',
      a.prompt,
    ];
    const result = await run(DSH_APP, args, { cwd, env: { ELECTRON_RUN_AS_NODE: '1' }, timeoutMs });
    const log = writeLog('dsh', a.prompt, result);
    const text = tail(result.stdout.trim(), 6000) || '(DSH 没有输出)';
    return {
      isError: result.code !== 0,
      text:
        result.code === 0
          ? `${text}\n\n（日志 ${log}）`
          : `DSH 退出码 ${result.code}\n\n${text}\n\n${tail(result.stderr, 2000)}\n\n（日志 ${log}）`,
    };
  }

  throw new Error(`未知工具：${name}`);
}

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'reinlab-harness', version: VERSION },
      },
    });
  }
  if (!id && method?.startsWith('notifications/')) return; // 通知不回包
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools } });
  if (method === 'tools/call') {
    try {
      const out = await callTool(params.name, params.arguments ?? {});
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: out.text }], isError: out.isError },
      });
    } catch (err) {
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `调用失败：${err.message}` }], isError: true },
      });
    }
  }
  return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `未知方法 ${method}` } });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg).catch((err) => send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } }));
  }
});

#!/usr/bin/env node
// 把 Claude Code 的会话记录导出成 Markdown，供 Agy（Antigravity）读取。
// 用法：node tooling/handoff/export-claude-history.mjs [源目录] [输出目录]
// 默认：~/.claude/projects → design/handoff/claude-history（已在 .gitignore 排除）
// 只导对话正文和工具调用摘要；thinking、工具返回值、文件快照不导。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const SRC = process.argv[2] ?? path.join(os.homedir(), '.claude', 'projects');
const OUT = path.resolve(process.argv[3] ?? path.join(process.cwd(), 'design/handoff/claude-history'));
const MAX_USER = 8000;
const MAX_ASSISTANT = 4000;
const MAX_TOOL_INPUT = 160;

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
};

const cut = (s, n) => (s.length <= n ? s : `${s.slice(0, n)}\n…（已截断，原 ${s.length} 字）`);

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

const toolSummary = (b) => {
  const input = b.input ?? {};
  const pick =
    input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.prompt ?? input.query ?? '';
  const extra = oneLine(typeof pick === 'string' ? pick : JSON.stringify(pick)).slice(0, MAX_TOOL_INPUT);
  return extra ? `- 工具 \`${b.name}\`：${extra}` : `- 工具 \`${b.name}\``;
};

const safeName = (s) =>
  oneLine(s)
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, '-')
    .slice(0, 60) || 'untitled';

const projectLabel = (slug) => {
  const m = /^-Users-[^-]+-(.*)$/.exec(slug);
  const raw = m ? m[1] : slug.replace(/^-/, '');
  const label = raw.replace(/-/g, '/').replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
  return label || '其他';
};

function exportSession(file, projectSlug) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  let title = '';
  let firstTs = '';
  let lastTs = '';
  let model = '';
  const out = [];
  let users = 0;
  let assistants = 0;
  let tools = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'custom-title' && e.customTitle) title = e.customTitle;
    if (e.type === 'agent-name' && e.agentName && !title) title = e.agentName;
    if (e.isSidechain) continue;
    if (e.timestamp) {
      firstTs ||= e.timestamp;
      lastTs = e.timestamp;
    }
    if (e.type === 'user' && e.message) {
      const content = e.message.content;
      if (Array.isArray(content) && content.some((b) => b && b.type === 'tool_result')) continue;
      const text = textOf(content).trim();
      if (!text) continue;
      if (!title) title = oneLine(text).slice(0, 40);
      users += 1;
      out.push(`\n## 用户\n\n${cut(text, MAX_USER)}\n`);
    } else if (e.type === 'assistant' && e.message) {
      model = e.message.model || model;
      const content = e.message.content;
      const blocks = Array.isArray(content) ? content : [];
      const text = textOf(blocks).trim();
      const toolBlocks = blocks.filter((b) => b && b.type === 'tool_use');
      if (text) {
        assistants += 1;
        out.push(`\n## Claude\n\n${cut(text, MAX_ASSISTANT)}\n`);
      }
      if (toolBlocks.length) {
        tools += toolBlocks.length;
        out.push(`\n${toolBlocks.map(toolSummary).join('\n')}\n`);
      }
    }
  }

  if (!out.length) return null;
  title ||= path.basename(file, '.jsonl');
  const date = (firstTs || '').slice(0, 10) || 'unknown';
  const dir = path.join(OUT, projectLabel(projectSlug));
  fs.mkdirSync(dir, { recursive: true });
  const sid = path.basename(file, '.jsonl').slice(0, 8);
  let target = path.join(dir, `${date}_${safeName(title)}.md`);
  if (fs.existsSync(target)) target = path.join(dir, `${date}_${safeName(title)}-${sid}.md`);
  const header = [
    `# ${title}`,
    '',
    `- 来源：Claude Code 会话 \`${path.basename(file)}\``,
    `- 项目：\`${projectLabel(projectSlug)}\``,
    `- 时间：${firstTs} → ${lastTs}`,
    `- 模型：${model || '未知'}`,
    `- 统计：用户 ${users} 条、Claude ${assistants} 条、工具调用 ${tools} 次（仅摘要）`,
    '',
    '> 本文件由 Claude Code 记录导出，thinking、工具返回值、文件快照均未包含。',
  ].join('\n');
  fs.writeFileSync(target, `${header}\n${out.join('')}`);
  return { project: projectSlug, title, date, users, assistants, tools, path: target, bytes: fs.statSync(target).size };
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const projects = fs
    .readdirSync(SRC, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  const sessions = [];
  for (const project of projects) {
    const dir = path.join(SRC, project);
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      try {
        const s = exportSession(path.join(dir, f), project);
        if (s) sessions.push(s);
        else fs.appendFileSync(path.join(OUT, 'skipped.txt'), `${path.join(dir, f)}\n`);
      } catch (err) {
        fs.appendFileSync(path.join(OUT, 'skipped.txt'), `${path.join(dir, f)}\t${err.message}\n`);
      }
    }
  }
  sessions.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const rows = sessions.map((s) => {
    const rel = path.relative(OUT, s.path).replace(/ /g, '%20');
    return `| ${s.date} | ${projectLabel(s.project)} | [${s.title}](${rel}) | ${s.users}/${s.assistants}/${s.tools} |`;
  });
  const totalMb = (sessions.reduce((n, s) => n + s.bytes, 0) / 1024 / 1024).toFixed(1);
  fs.writeFileSync(
    path.join(OUT, 'index.md'),
    [
      '# Claude Code 聊天记录导出',
      '',
      `导出时间：${new Date().toISOString()}；会话 ${sessions.length} 个，共 ${totalMb} MB。`,
      '',
      '给 Agy 用：在 Agy 里打开本项目，让它按需读 `design/handoff/claude-history/index.md`，再读对应会话文件。',
      '',
      '| 日期 | 项目 | 会话 | 用户/Claude/工具 |',
      '|---|---|---|---|',
      ...rows,
      '',
    ].join('\n'),
  );
  console.log(`导出 ${sessions.length} 个会话，${totalMb} MB → ${OUT}`);
}

main();

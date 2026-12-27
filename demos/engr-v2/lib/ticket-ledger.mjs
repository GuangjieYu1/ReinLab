// Event-sourced disk ledger for ENGR Ticket Lead sessions (.data/tickets/<pid>/<chgId>/).
// Keeps Lead context lean, isolates subagent artifacts, projects real-time Kanban/Chat views,
// and persists structured decision/rework history for post-hoc engineering analytics.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

let TICKETS_ROOT = '';

export function initTicketLedger(dataDir) {
  TICKETS_ROOT = path.join(dataDir, 'tickets');
  fs.mkdirSync(TICKETS_ROOT, { recursive: true });
}

function safeId(raw, fallback = 'default') {
  const s = String(raw || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return s || fallback;
}

export function ticketDirOf(pid, chgId) {
  if (!TICKETS_ROOT) throw new Error('ticket-ledger not initialized');
  const dir = path.join(TICKETS_ROOT, safeId(pid), safeId(chgId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function appendJsonlSync(filePath, obj) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n';
  fs.appendFileSync(filePath, line, 'utf8');
  return obj;
}

function readJsonlSync(filePath, limit = 120) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split('\n').filter((l) => l.trim());
    const sliced = limit > 0 ? lines.slice(-limit) : lines;
    const out = [];
    for (const line of sliced) {
      try { out.push(JSON.parse(line)); } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

export function appendTicketChat(pid, chgId, entry) {
  const dir = ticketDirOf(pid, chgId);
  const item = {
    id: entry.id || `MSG-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    at: entry.at || new Date().toISOString(),
    role: entry.role || 'assistant', // 'user' | 'assistant' | 'tool' | 'system'
    agent: entry.agent || 'LEAD', // 'LEAD' | 'SCOUT' | 'BUILDER' | 'REVIEWER' | 'VERIFIER' | 'PUSHER'
    phase: entry.phase || '',
    cardId: entry.cardId || '',
    toolName: entry.toolName || '',
    text: String(entry.text || '').slice(0, 6000),
    detail: entry.detail ? String(entry.detail).slice(0, 2000) : '',
    sessionId: entry.sessionId || '',
  };
  appendJsonlSync(path.join(dir, 'chat.jsonl'), item);
  return item;
}

export function readTicketChat(pid, chgId, limit = 120) {
  const dir = ticketDirOf(pid, chgId);
  return readJsonlSync(path.join(dir, 'chat.jsonl'), limit);
}

export function appendTicketTimeline(pid, chgId, event) {
  const dir = ticketDirOf(pid, chgId);
  const item = {
    id: event.id || `EV-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    at: event.at || new Date().toISOString(),
    stage: event.stage || '', // 'plan_grill' | 'matt_pocock' | 'converge_boot' | 'smart_test' | 'react_rework' | 'smart_push'
    agent: event.agent || 'LEAD',
    kind: event.kind || 'status', // 'status' | 'dispatch' | 'decision' | 'rework' | 'snapshot' | 'push' | 'interrupt' | 'error'
    cardId: event.cardId || '',
    summary: String(event.summary || '').slice(0, 500),
    meta: event.meta && typeof event.meta === 'object' ? event.meta : undefined,
  };
  appendJsonlSync(path.join(dir, 'timeline.jsonl'), item);
  return item;
}

export function readTicketTimeline(pid, chgId, limit = 160) {
  const dir = ticketDirOf(pid, chgId);
  return readJsonlSync(path.join(dir, 'timeline.jsonl'), limit);
}

export function appendTicketDecision(pid, chgId, decision) {
  const dir = ticketDirOf(pid, chgId);
  const item = {
    at: new Date().toISOString(),
    round: Number(decision.round || 1),
    questionId: String(decision.questionId || ''),
    question: String(decision.question || '').slice(0, 300),
    chosenKey: String(decision.chosenKey || ''),
    chosenText: String(decision.chosenText || '').slice(0, 400),
    reason: String(decision.reason || '').slice(0, 400),
  };
  appendJsonlSync(path.join(dir, 'decisions.jsonl'), item);
  return item;
}

export function readTicketDecisions(pid, chgId) {
  const dir = ticketDirOf(pid, chgId);
  return readJsonlSync(path.join(dir, 'decisions.jsonl'), 200);
}

export async function writeTicketArtifact(pid, chgId, filename, data) {
  const dir = ticketDirOf(pid, chgId);
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const full = path.join(dir, safeName);
  const tmp = `${full}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), ...data }, null, 2), 'utf8');
  await fsp.rename(tmp, full);
  return full;
}

export function writeTicketArtifactSync(pid, chgId, filename, data) {
  const dir = ticketDirOf(pid, chgId);
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const full = path.join(dir, safeName);
  const tmp = `${full}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), ...data }, null, 2), 'utf8');
  fs.renameSync(tmp, full);
  return full;
}

export function readTicketArtifact(pid, chgId, filename) {
  const dir = ticketDirOf(pid, chgId);
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const full = path.join(dir, safeName);
  if (!fs.existsSync(full)) return null;
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch {
    return null;
  }
}

export function readFeatureContract(pid, chgId) {
  return readTicketArtifact(pid, chgId, 'features.json');
}

export async function writeFeatureContract(pid, chgId, contract) {
  return writeTicketArtifact(pid, chgId, 'features.json', contract);
}

export function readAutonomyState(pid, chgId) {
  return readTicketArtifact(pid, chgId, 'autonomy.json');
}

export async function writeAutonomyState(pid, chgId, state) {
  return writeTicketArtifact(pid, chgId, 'autonomy.json', state);
}

export async function writeBlockEvidence(pid, chgId, runId, evidence) {
  const fname = `block-${safeId(runId, 'latest')}.json`;
  return writeTicketArtifact(pid, chgId, fname, evidence);
}

export function readLatestBlockEvidence(pid, chgId, runId = '') {
  if (runId) {
    const exact = readTicketArtifact(pid, chgId, `block-${safeId(runId, 'latest')}.json`);
    if (exact) return exact;
  }
  const dir = ticketDirOf(pid, chgId);
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => f.startsWith('block-') && f.endsWith('.json'))
      .sort()
      .reverse();
    if (!files.length) return null;
    return JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
  } catch {
    return null;
  }
}

export function recoverInterruptedAutonomyRuns() {
  if (!TICKETS_ROOT || !fs.existsSync(TICKETS_ROOT)) return 0;
  let recovered = 0;
  for (const pidDir of fs.readdirSync(TICKETS_ROOT)) {
    const pFull = path.join(TICKETS_ROOT, pidDir);
    if (!fs.statSync(pFull).isDirectory()) continue;
    for (const chgDir of fs.readdirSync(pFull)) {
      const aPath = path.join(pFull, chgDir, 'autonomy.json');
      if (!fs.existsSync(aPath)) continue;
      try {
        const cur = JSON.parse(fs.readFileSync(aPath, 'utf8'));
        if (cur?.autonomyState === 'running') {
          cur.autonomyState = 'paused';
          cur.pauseReason = '服务重启，已保留现场等待人工恢复';
          cur.updatedAt = new Date().toISOString();
          fs.writeFileSync(`${aPath}.tmp`, JSON.stringify(cur, null, 2), 'utf8');
          fs.renameSync(`${aPath}.tmp`, aPath);
          recovered += 1;
        }
      } catch {}
    }
  }
  return recovered;
}

export function getTicketAnalytics(pid, chgId) {
  const timeline = readTicketTimeline(pid, chgId, 500);
  const decisions = readTicketDecisions(pid, chgId);
  const chat = readTicketChat(pid, chgId, 500);
  const reworkEvents = timeline.filter((e) => e.kind === 'rework' || e.stage === 'react_rework');
  const interrupts = timeline.filter((e) => e.kind === 'interrupt');
  const subagentCounts = {};
  for (const e of timeline) {
    const a = e.agent || 'LEAD';
    subagentCounts[a] = (subagentCounts[a] || 0) + 1;
  }
  const firstAt = timeline[0]?.at || chat[0]?.at || '';
  const lastAt = timeline[timeline.length - 1]?.at || chat[chat.length - 1]?.at || '';
  const durationSec = (firstAt && lastAt)
    ? Math.max(0, Math.round((new Date(lastAt).getTime() - new Date(firstAt).getTime()) / 1000))
    : 0;
  return {
    decisionsCount: decisions.length,
    timelineCount: timeline.length,
    chatCount: chat.length,
    reworkRounds: reworkEvents.length,
    interruptCount: interrupts.length,
    subagentCounts,
    durationSec,
    ledgerDir: ticketDirOf(pid, chgId),
  };
}

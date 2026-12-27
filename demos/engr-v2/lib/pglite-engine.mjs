// ENGR v2 · Real PGlite Isolated Database + PostgreSQL PL/pgSQL NOTIFY Row-Diff Engine
// Zero Docker required: each project gets an isolated PGlite instance seeded from .engr/db-seed/seed.sql
// and armed with generic AFTER INSERT/UPDATE/DELETE triggers firing NOTIFY engr_row_change.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const WATCHED_TABLES = ['orders', 'wallet_accounts', 'audit_events'];

export const DEFAULT_SEED_SQL = `-- ReinLab ENGR v2 · PGlite Isolated Seed (.engr/db-seed/seed.sql)
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  order_no TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  amount_cents INT NOT NULL,
  discount_cents INT NOT NULL DEFAULT 0,
  final_cents INT NOT NULL,
  coupon_code TEXT,
  status TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wallet_accounts (
  id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  balance_cents INT NOT NULL DEFAULT 10000,
  frozen_cents INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_events (
  id SERIAL PRIMARY KEY,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO wallet_accounts (user_id, balance_cents, frozen_cents)
VALUES
  ('u_alice', 18000, 0),
  ('u_bob', 9500, 0),
  ('u_demo', 25000, 0),
  ('u_promo', 5000, 0),
  ('u_human_tester', 12000, 0)
ON CONFLICT (user_id) DO NOTHING;

INSERT INTO orders (order_no, user_id, amount_cents, discount_cents, final_cents, coupon_code, status)
VALUES
  ('ORD-2026-001', 'u_alice', 5000, 1000, 4000, 'VIP20', 'PAID'),
  ('ORD-2026-002', 'u_bob', 1200, 500, 700, 'NEW500', 'PENDING_PAY')
ON CONFLICT (order_no) DO NOTHING;

INSERT INTO audit_events (entity_id, action, detail)
VALUES
  ('ORD-2026-001', 'SEED_ORDER', '{"source":"pglite_db_seed","rule":"floor_100_cents"}'::jsonb);
`;

const TRIGGER_SETUP_SQL = `
CREATE OR REPLACE FUNCTION engr_notify_row_change() RETURNS trigger AS $$
DECLARE
  v_before jsonb := NULL;
  v_after jsonb := NULL;
  v_pk text := '';
  v_changed text[] := ARRAY[]::text[];
  v_key text;
  v_payload jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_after := to_jsonb(NEW);
    v_pk := COALESCE(v_after->>'id', v_after->>'order_no', v_after->>'user_id', '');
    SELECT COALESCE(array_agg(k), ARRAY[]::text[]) INTO v_changed FROM jsonb_object_keys(v_after) AS k;
  ELSIF TG_OP = 'UPDATE' THEN
    v_before := to_jsonb(OLD);
    v_after := to_jsonb(NEW);
    v_pk := COALESCE(v_after->>'id', v_after->>'order_no', v_after->>'user_id', '');
    FOR v_key IN SELECT k FROM jsonb_object_keys(v_after) AS k LOOP
      IF (v_before->v_key) IS DISTINCT FROM (v_after->v_key) THEN
        v_changed := array_append(v_changed, v_key);
      END IF;
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    v_before := to_jsonb(OLD);
    v_pk := COALESCE(v_before->>'id', v_before->>'order_no', v_before->>'user_id', '');
    SELECT COALESCE(array_agg(k), ARRAY[]::text[]) INTO v_changed FROM jsonb_object_keys(v_before) AS k;
  END IF;

  v_payload := jsonb_build_object(
    'table', TG_TABLE_NAME,
    'op', TG_OP,
    'pk', v_pk,
    'before', v_before,
    'after', v_after,
    'changedCols', to_jsonb(v_changed),
    'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  PERFORM pg_notify('engr_row_change', v_payload::text);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_engr_orders ON orders;
CREATE TRIGGER trg_engr_orders
  AFTER INSERT OR UPDATE OR DELETE ON orders
  FOR EACH ROW EXECUTE FUNCTION engr_notify_row_change();

DROP TRIGGER IF EXISTS trg_engr_wallet_accounts ON wallet_accounts;
CREATE TRIGGER trg_engr_wallet_accounts
  AFTER INSERT OR UPDATE OR DELETE ON wallet_accounts
  FOR EACH ROW EXECUTE FUNCTION engr_notify_row_change();

DROP TRIGGER IF EXISTS trg_engr_audit_events ON audit_events;
CREATE TRIGGER trg_engr_audit_events
  AFTER INSERT OR UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION engr_notify_row_change();
`;

// Cached PGlite instances per projectId (live isolated session)
const projectInstances = new Map();
let cachedProbe = null;

function normalizeRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}

export async function ensureProjectSeedFile(seedDir) {
  await fsp.mkdir(seedDir, { recursive: true });
  const seedFile = path.join(seedDir, 'seed.sql');
  if (!fs.existsSync(seedFile)) {
    await fsp.writeFile(seedFile, DEFAULT_SEED_SQL, 'utf8');
  }
  return seedFile;
}

export async function probePglite() {
  if (cachedProbe) return cachedProbe;
  try {
    const db = new PGlite();
    await db.waitReady;
    const res = await db.query('SELECT version() AS v');
    const verRaw = String(res.rows?.[0]?.v || 'PostgreSQL (PGlite)');
    const version = verRaw.split(' on ')[0] || verRaw.slice(0, 48);
    await db.close();
    cachedProbe = { available: true, engine: 'pglite', version };
    return cachedProbe;
  } catch (err) {
    return { available: false, engine: 'pglite', version: '', error: String(err?.message || err) };
  }
}

async function createSeededInstance(seedDir, schemaLabel = 'pglite_isolated') {
  const seedFile = seedDir ? await ensureProjectSeedFile(seedDir) : null;
  const seedSql = seedFile ? await fsp.readFile(seedFile, 'utf8') : DEFAULT_SEED_SQL;

  const db = new PGlite();
  await db.waitReady;

  // 1. Seed schema & baseline fixtures first (before attaching trigger so seed doesn't emit noise)
  await db.exec(seedSql);

  // 2. Install generic PL/pgSQL NOTIFY trigger on all business tables
  await db.exec(TRIGGER_SETUP_SQL);

  // 3. Attach persistent LISTEN on engr_row_change into a controllable capture buffer
  const state = {
    db,
    schemaName: schemaLabel,
    capturing: false,
    buffer: [],
    version: 'PostgreSQL (PGlite)',
    unlisten: null,
  };

  try {
    const vr = await db.query('SELECT version() AS v');
    state.version = String(vr.rows?.[0]?.v || '').split(' on ')[0] || 'PostgreSQL (PGlite)';
  } catch { /* ignore */ }

  state.unlisten = await db.listen('engr_row_change', (payload) => {
    if (!state.capturing) return;
    try {
      const evt = JSON.parse(payload);
      state.buffer.push(evt);
    } catch {
      state.buffer.push({ table: 'unknown', op: 'UNKNOWN', pk: '', before: null, after: null, changedCols: [], raw: payload, at: new Date().toISOString() });
    }
  });

  return state;
}

export async function getOrCreateProjectDb(projectId, seedDir) {
  if (projectInstances.has(projectId)) {
    return projectInstances.get(projectId);
  }
  const schemaLabel = `pglite_${String(projectId).replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase()}`;
  const inst = await createSeededInstance(seedDir, schemaLabel);
  projectInstances.set(projectId, inst);
  return inst;
}

export async function resetProjectDb(projectId, seedDir) {
  const prev = projectInstances.get(projectId);
  if (prev) {
    try { if (typeof prev.unlisten === 'function') await prev.unlisten(); } catch {}
    try { await prev.db.close(); } catch {}
    projectInstances.delete(projectId);
  }
  const inst = await getOrCreateProjectDb(projectId, seedDir);
  return snapshotInstance(inst);
}

export async function closeProjectDb(projectId) {
  const prev = projectInstances.get(projectId);
  if (!prev) return;
  try { if (typeof prev.unlisten === 'function') await prev.unlisten(); } catch {}
  try { await prev.db.close(); } catch {}
  projectInstances.delete(projectId);
}

export async function snapshotInstance(inst) {
  const tables = {};
  for (const t of WATCHED_TABLES) {
    try {
      const res = await inst.db.query(`SELECT * FROM "${t}" ORDER BY id ASC LIMIT 80`);
      tables[t] = (res.rows || []).map(normalizeRow);
    } catch {
      tables[t] = [];
    }
  }
  return {
    engine: 'pglite',
    version: inst.version,
    schemaName: inst.schemaName,
    triggerActive: true,
    notifyChannel: 'engr_row_change',
    capturedAt: new Date().toISOString(),
    tables,
  };
}

export async function snapshotProjectDb(projectId, seedDir) {
  const inst = await getOrCreateProjectDb(projectId, seedDir);
  return snapshotInstance(inst);
}

/**
 * Execute a callback while capturing every real PostgreSQL NOTIFY engr_row_change event
 * emitted by PL/pgSQL triggers on orders / wallet_accounts / audit_events.
 */
async function captureNotifyEvents(inst, fn) {
  inst.buffer = [];
  inst.capturing = true;
  try {
    const out = await fn(inst.db);
    // Allow any microtask-queued notifications from PGlite to flush cleanly
    await new Promise((r) => setTimeout(r, 15));
    const events = inst.buffer.slice();
    return { out, events };
  } finally {
    inst.capturing = false;
    inst.buffer = [];
  }
}

export async function mutateProjectDb(projectId, seedDir, payload = {}, { instanceOverride = null } = {}) {
  const inst = instanceOverride || await getOrCreateProjectDb(projectId, seedDir);
  const {
    action = 'create_order',
    userId = 'u_human_tester',
    amountCents = 800,
    couponCode = '',
    orderNo = '',
    minFloorCents = 100,
    allowZeroFloor = false,
  } = payload;

  const trace = [];

  const { out: result, events: pgDiffs } = await captureNotifyEvents(inst, async (db) => {
    if (action === 'open_checkout' || action === 'fill_form') {
      trace.push(`UI ${action === 'open_checkout' ? 'OPEN /sandbox-app' : 'INPUT checkout form'} { userId:"${userId}", amountCents:${amountCents}, coupon:"${couponCode || 'NONE'}" }`);
      const wallet = await db.query('SELECT user_id, balance_cents FROM wallet_accounts WHERE user_id = $1', [userId]);
      if (wallet.rows.length) {
        trace.push(`GET /api/wallet/${userId} → 200 OK (balance_cents=${wallet.rows[0].balance_cents})`);
      }
      return { uiStep: action, userId, amountCents, couponCode };
    }

    if (action === 'create_order') {
      const amt = Math.max(0, Math.round(Number(amountCents) || 0));
      let discount = 0;
      if (couponCode === 'VIP20') discount = Math.round(amt * 0.2);
      else if (couponCode === 'NEW500') discount = 500;
      else if (couponCode === 'FREE100') discount = amt;
      const floor = allowZeroFloor ? 0 : minFloorCents;
      const finalCents = Math.max(floor, amt - discount);
      const no = orderNo || `ORD-${String(Date.now()).slice(-6)}`;

      trace.push(`POST /sandbox-app/api/orders { userId:"${userId}", amountCents:${amt}, coupon:"${couponCode || ''}" }`);
      trace.push(`DOMAIN pricing.applyCoupon → discount=${discount}, floor=${floor}, finalCents=${finalCents}`);

      // Ensure wallet row exists for new user if needed
      await db.query(
        `INSERT INTO wallet_accounts (user_id, balance_cents, frozen_cents)
         VALUES ($1, 10000, 0)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId || 'u_guest'],
      );

      const ins = await db.query(
        `INSERT INTO orders (order_no, user_id, amount_cents, discount_cents, final_cents, coupon_code, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING_PAY')
         RETURNING *`,
        [no, userId || 'u_guest', amt, discount, finalCents, couponCode || null],
      );
      await db.query(
        `INSERT INTO audit_events (entity_id, action, detail)
         VALUES ($1, 'ORDER_CREATED', $2::jsonb)`,
        [no, JSON.stringify({ amountCents: amt, discount, finalCents, couponCode: couponCode || null, floor })],
      );
      trace.push(`SQL INSERT orders RETURNING id=${ins.rows[0].id} (order_no=${no}, final_cents=${finalCents}, status=PENDING_PAY)`);
      trace.push(`SQL INSERT audit_events (entity_id=${no}, action=ORDER_CREATED)`);
      return normalizeRow(ins.rows[0]);
    }

    if (action === 'pay_order') {
      trace.push(`POST /sandbox-app/api/orders/${orderNo}/pay`);
      const cur = await db.query('SELECT * FROM orders WHERE order_no = $1', [orderNo]);
      if (!cur.rows.length) throw new Error(`未找到订单 ${orderNo}`);
      const ord = cur.rows[0];

      const upd = await db.query(
        `UPDATE orders SET status = 'PAID', updated_at = now() WHERE order_no = $1 RETURNING *`,
        [orderNo],
      );
      await db.query(
        `UPDATE wallet_accounts
         SET balance_cents = GREATEST(0, balance_cents - $1), updated_at = now()
         WHERE user_id = $2`,
        [ord.final_cents, ord.user_id],
      );
      await db.query(
        `INSERT INTO audit_events (entity_id, action, detail)
         VALUES ($1, 'ORDER_PAID', $2::jsonb)`,
        [orderNo, JSON.stringify({ previous: ord.status, current: 'PAID', chargedCents: ord.final_cents })],
      );
      trace.push(`SQL UPDATE orders SET status='PAID' WHERE order_no='${orderNo}'`);
      trace.push(`SQL UPDATE wallet_accounts SET balance_cents = balance_cents - ${ord.final_cents} WHERE user_id='${ord.user_id}'`);
      trace.push(`SQL INSERT audit_events (action=ORDER_PAID)`);
      return normalizeRow(upd.rows[0]);
    }

    if (action === 'cancel_order') {
      trace.push(`POST /sandbox-app/api/orders/${orderNo}/cancel`);
      const cur = await db.query('SELECT * FROM orders WHERE order_no = $1', [orderNo]);
      if (!cur.rows.length) throw new Error(`未找到订单 ${orderNo}`);
      const ord = cur.rows[0];
      const upd = await db.query(
        `UPDATE orders SET status = 'CANCELLED', updated_at = now() WHERE order_no = $1 RETURNING *`,
        [orderNo],
      );
      await db.query(
        `INSERT INTO audit_events (entity_id, action, detail)
         VALUES ($1, 'ORDER_CANCELLED', $2::jsonb)`,
        [orderNo, JSON.stringify({ previous: ord.status, current: 'CANCELLED' })],
      );
      trace.push(`SQL UPDATE orders SET status='CANCELLED' WHERE order_no='${orderNo}'`);
      trace.push(`SQL INSERT audit_events (action=ORDER_CANCELLED)`);
      return normalizeRow(upd.rows[0]);
    }

    throw new Error(`未知操作：${action}`);
  });

  const snapshot = await snapshotInstance(inst);
  const diff = summarizePgDiffs(pgDiffs);
  return { result, trace, pgDiffs, diff, after: snapshot, snapshot };
}

export function summarizePgDiffs(pgDiffs = []) {
  return {
    totalChanges: pgDiffs.length,
    inserts: pgDiffs.filter((c) => c.op === 'INSERT').length,
    updates: pgDiffs.filter((c) => c.op === 'UPDATE').length,
    deletes: pgDiffs.filter((c) => c.op === 'DELETE').length,
    changes: pgDiffs,
  };
}

/**
 * Run a full verification scenario against a fresh isolated PGlite clone (seeded from .engr/db-seed/seed.sql)
 * and ALSO mirror the run's final DB state into the project's live PGlite instance so the H5 iframe reflects it.
 */
export async function runScenarioOnIsolatedPglite({ projectId, seedDir, scenario, allowZeroFloor }) {
  // Fresh isolated clone per verification run (1-second zero-Docker isolation!)
  const schemaLabel = `pglite_${String(projectId).replace(/[^a-z0-9]/gi, '').slice(0, 10).toLowerCase()}_${Date.now().toString(36).slice(-4)}`;
  const inst = await createSeededInstance(seedDir, schemaLabel);

  const frames = [];
  let lastOrderNo = null;
  let lastCreatedOrder = null;

  const steps = Array.isArray(scenario.steps) ? scenario.steps : [];
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    const payload = { ...(st.payload || {}), allowZeroFloor };
    if (payload.useLastOrder && lastOrderNo) payload.orderNo = lastOrderNo;

    const mut = await mutateProjectDb(projectId, seedDir, { action: st.action, ...payload }, { instanceOverride: inst });
    if (mut.result?.order_no) {
      lastOrderNo = mut.result.order_no;
      if (st.action === 'create_order') lastCreatedOrder = mut.result;
    }

    const defaultCoord = defaultCoordForAction(st.action);
    frames.push({
      idx: i,
      stepLabel: st.label || `Step ${i + 1}`,
      action: st.action,
      coord: st.coord || defaultCoord,
      status: 'ok',
      httpTrace: mut.trace,
      pgDiffs: mut.pgDiffs,
      diff: mut.diff,
      result: mut.result,
      snapshot: mut.snapshot,
    });
  }

  // Evaluate scenario assertion
  let actualPassed = true;
  let actualDetail = '全部步骤执行完毕';
  const rule = scenario.assertionRule || {};
  if (rule.kind === 'final_cents_eq') {
    actualPassed = Number(lastCreatedOrder?.final_cents) === Number(rule.expected);
    actualDetail = `期望 orders.final_cents = ${rule.expected}，实际 = ${lastCreatedOrder?.final_cents}`;
  } else if (rule.kind === 'final_cents_gte') {
    actualPassed = Number(lastCreatedOrder?.final_cents ?? -1) >= Number(rule.min);
    actualDetail = `旧断言要求 orders.final_cents >= ${rule.min}，实际 = ${lastCreatedOrder?.final_cents}`;
  } else if (rule.kind === 'status_eq') {
    const lastOrdRow = frames.at(-1)?.result;
    actualPassed = lastOrdRow?.status === rule.expected;
    actualDetail = `期望 orders.status = ${rule.expected}，实际 = ${lastOrdRow?.status}`;
  }

  const verdictObj = evaluateEvolutionVerdict({
    actualPassed,
    expectedOutcome: scenario.expectedOutcome,
  });

  // Mark final frame status to reflect verdict visually on the timeline
  if (frames.length) {
    const lastFrame = frames[frames.length - 1];
    if (verdictObj.verdict === 'EXPECTED_FAIL') lastFrame.status = 'warn';
    else if (verdictObj.verdict === 'FAIL' || verdictObj.verdict === 'UNEXPECTED_PASS') lastFrame.status = 'fail';
    else lastFrame.status = 'ok';
  }

  const finalSnapshot = await snapshotInstance(inst);

  // Swap this isolated run instance in as the project's live inspectable DB (closing previous) so H5 takeover sees exact state
  const prev = projectInstances.get(projectId);
  if (prev) {
    try { if (typeof prev.unlisten === 'function') await prev.unlisten(); } catch {}
    try { await prev.db.close(); } catch {}
  }
  projectInstances.set(projectId, inst);

  return {
    schemaName: inst.schemaName,
    actualPassed,
    actualDetail,
    verdictObj,
    frames,
    snapshot: finalSnapshot,
  };
}

function defaultCoordForAction(action) {
  if (action === 'open_checkout') return { x: 10, y: 8, w: 80, h: 16 };
  if (action === 'fill_form') return { x: 8, y: 30, w: 84, h: 30 };
  if (action === 'create_order') return { x: 8, y: 56, w: 84, h: 12 };
  if (action === 'pay_order') return { x: 52, y: 74, w: 40, h: 12 };
  if (action === 'cancel_order') return { x: 68, y: 74, w: 26, h: 12 };
  return { x: 12, y: 40, w: 76, h: 18 };
}

// Evolution-aware 4-state verdict: PASS | EXPECTED_FAIL | UNEXPECTED_PASS | FAIL
export function evaluateEvolutionVerdict({ actualPassed, expectedOutcome }) {
  const want = expectedOutcome === 'EXPECT_FAIL' ? 'EXPECT_FAIL' : 'PASS';
  if (want === 'PASS' && actualPassed) {
    return {
      verdict: 'PASS',
      label: 'PASS · 达标通过',
      severity: 'ok',
      explanation: '拟人化操作与隔离 PGlite 真实行变更均符合当前需求预期。',
    };
  }
  if (want === 'EXPECT_FAIL' && !actualPassed) {
    return {
      verdict: 'EXPECTED_FAIL',
      label: 'EXPECTED_FAIL · 需求已演化',
      severity: 'warn',
      explanation: '该旧用例在新需求逻辑下本应失效——失败证明 v2 新逻辑（如 FREE100 0元免底价）已生效；可一键迁移为新版用例。',
    };
  }
  if (want === 'EXPECT_FAIL' && actualPassed) {
    return {
      verdict: 'UNEXPECTED_PASS',
      label: 'UNEXPECTED_PASS · 危险',
      severity: 'danger',
      explanation: '关联需求已破坏性演化，旧用例本应失效却意外通过！说明新逻辑未生效或存在绕过路径，需立即反思回流。',
    };
  }
  return {
    verdict: 'FAIL',
    label: 'FAIL · 未达预期真状态',
    severity: 'danger',
    explanation: '实际系统行为或数据库行状态未达到需求预期，请生成反思卡并打回 04 开发修复。',
  };
}

import type { InboxReport, InboxReportFeed, InboxRiskReport, InboxAdapter, InboxPromotion, InboxQuestion, InboxAsk, PromotionItem, EvidenceView } from '../components/inbox/inboxTypes';
import { api, decide, inbox, sessionGeneration } from './research-live';
import { isInboxSwarmCard } from '../components/inbox/SwarmCard';

type Ports = { api: typeof api; decide: typeof decide; inbox: typeof inbox; generation: typeof sessionGeneration };
const unavailable = () => Error('收件箱来源或会话已变化，请刷新。');
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
function items(value: unknown): PromotionItem[] {
  // 旧条目格式异常只跳过这一条，不拖垮整箱：一条坏数据不该让收件箱永远停在「正在读取」。
  if (!Array.isArray(value)) return [];
  return value.filter(v => object(v) && typeof v.key === 'string' && 'value' in v && Array.isArray(v.evidence) && v.evidence.every((e: unknown) => typeof e === 'string')) as PromotionItem[];
}
function effects(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(effects);
  if (typeof value === 'string') return [value];
  if (value === undefined || value === null) return [];
  // API has already scrubbed private metadata. Text nodes remain escaped by Claude's component.
  return [JSON.stringify(value, null, 2)];
}
function nativeQuestions(value: unknown): InboxQuestion[] | undefined {
  if (!Array.isArray(value) || value.length !== 1) return undefined;
  const event = value[0];
  if (!object(event) || event.source?.type !== 'question.asked' || !object(event.properties)) return undefined;
  const questions = event.properties.questions;
  if (!Array.isArray(questions) || questions.length === 0 || questions.length > 64 || questions.some(q =>
    !object(q) || typeof q.question !== 'string' || typeof q.header !== 'string' ||
    !Array.isArray(q.options) || q.options.length > 64 || q.options.some((o: unknown) => !object(o) || typeof o.label !== 'string' || typeof o.description !== 'string') ||
    (q.multiple !== undefined && typeof q.multiple !== 'boolean') || (q.custom !== undefined && typeof q.custom !== 'boolean')
  )) return undefined;
  return questions.map(q => ({ question: q.question, header: q.header,
    options: q.options.map((o: { label: string; description: string }) => ({ label: o.label, description: o.description })),
    ...(q.multiple === undefined ? {} : { multiple: q.multiple }),
    ...(q.custom === undefined ? {} : { custom: q.custom }),
  }));
}
function askOf(value: unknown): InboxAsk | undefined {
  if (!object(value) || !Array.isArray(value.candidates)) return undefined;
  const candidates = value.candidates.filter((c: unknown) => object(c) && typeof c.id === 'string' && typeof c.title === 'string')
    .map((c: any) => ({ id: c.id, title: c.title, ...(typeof c.authors === 'string' ? { authors: c.authors } : {}), ...(typeof c.venue === 'string' ? { venue: c.venue } : {}) }));
  return { multi: value.multi === true, candidates };
}
export function createLiveInboxAdapter(ports: Ports = { api, decide, inbox, generation: sessionGeneration }): InboxAdapter {
  let generation = -1;
  let promotions = new Map<string, InboxPromotion>();
  let approvals = new Map<string, { state: string; kind: string; sent?: boolean; effects?: unknown }>();
  const current = () => { if (generation !== ports.generation()) throw unavailable(); };
  const source = (ref: string, field: 'evidence' | 'supersedes') => {
    current();
    return [...promotions.values()].find(p => p.items.some(i => field === 'evidence' ? i.evidence.includes(ref) : i.supersedes === ref));
  };
  const parseRisk = (v: unknown): InboxRiskReport | null => {
    if (!object(v) || v.kind !== 'automation_risk') return null;
    if (
      typeof v.id !== 'string' || typeof v.incidentId !== 'string' || typeof v.runId !== 'string' ||
      typeof v.dossierId !== 'string' || typeof v.nodeId !== 'string' || typeof v.ruleId !== 'string' ||
      typeof v.entityKey !== 'string' || typeof v.title !== 'string' || typeof v.href !== 'string' ||
      typeof v.flowVersion !== 'number' || typeof v.score !== 'number' || typeof v.threshold !== 'number'
    ) return null;
    return {
      kind: 'automation_risk',
      id: v.id,
      incidentId: v.incidentId,
      runId: v.runId,
      dossierId: v.dossierId,
      dossierTitle: typeof v.dossierTitle === 'string' ? v.dossierTitle : '自动化流程',
      flowVersion: v.flowVersion,
      nodeId: v.nodeId,
      ruleId: v.ruleId,
      entityKey: v.entityKey,
      severity: v.severity === 'critical' ? 'critical' : 'warning',
      title: v.title,
      score: v.score,
      threshold: v.threshold,
      unit: typeof v.unit === 'string' ? v.unit : '',
      at: typeof v.at === 'string' ? v.at : '',
      readAt: typeof v.readAt === 'string' ? v.readAt : null,
      href: v.href,
    };
  };
  const fetchReportFeed = async (cursor?: string): Promise<InboxReportFeed> => {
    const expected = ports.generation();
    const path = cursor ? `/v1/reports?riskCursor=${encodeURIComponent(cursor)}` : "/v1/reports";
    const value = await ports.api(path);
    if (expected !== ports.generation()) throw unavailable();
    const list = Array.isArray(value?.items) ? value.items : [];
    const STATE: Record<string, InboxReport["state"]> = { completed: "completed", interrupted: "interrupted", failed: "failed", cancelled: "cancelled" };
    const mappedItems = list.map((r: any): InboxReport => {
      const layers = Number(r.produced?.layers ?? 0), findings = Number(r.produced?.findings ?? 0);
      const at = r.endedAt ? new Date(r.endedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
      return {
        id: String(r.runId), runId: String(r.runId),
        title: `精读${r.state === "completed" ? "完成" : "结束"}：${r.dossierTitle ?? "未命名档案"}${layers ? `（讲解 ${layers} 层、发现 ${findings} 张）` : ""}`,
        state: STATE[r.state] ?? "failed", reason: r.reason ?? undefined, artifacts: layers + findings, at,
        source: { bench: "research", dossierId: String(r.dossierId), dossierTitle: String(r.dossierTitle ?? ""), runId: String(r.runId), roleId: "research-read" },
      };
    });
    const rawRisks = Array.isArray(value?.risks) ? value.risks : [];
    const risks = rawRisks.map(parseRisk).filter((r: InboxRiskReport | null): r is InboxRiskReport => r !== null);
    const unreadRiskCount = typeof value?.unreadRiskCount === 'number' && Number.isFinite(value.unreadRiskCount) ? value.unreadRiskCount : risks.filter((r: InboxRiskReport) => !r.readAt).length;
    const nextRiskCursor = typeof value?.nextRiskCursor === 'string' ? value.nextRiskCursor : null;
    return { items: mappedItems, risks, unreadRiskCount, nextRiskCursor };
  };
  return {
    // 任务报告：GET /v1/reports（只读，结束了的任务；不需要批准）
    async reports() {
      const feed = await fetchReportFeed();
      return feed.items;
    },
    async reportFeed(cursor) {
      return fetchReportFeed(cursor);
    },
    async markRiskRead(id) {
      const expected = ports.generation();
      const res = await ports.api(`/v1/reports/${encodeURIComponent(id)}/read`, {});
      if (expected !== ports.generation()) throw unavailable();
      return {
        id: String(res?.id ?? id),
        readAt: String(res?.readAt ?? new Date().toISOString()),
        unreadRiskCount: typeof res?.unreadRiskCount === 'number' ? res.unreadRiskCount : 0,
      };
    },
    async load() {
      const expected = ports.generation();
      const data = await ports.inbox();
      if (expected !== ports.generation()) throw unavailable();
      const mapped = (Array.isArray(data.promotions) ? data.promotions : [])
        .filter(p => object(p) && typeof p.id === 'string')
        .map(p => ({ ...p, items: items(p.items) }))
        .filter(p => p.items.length > 0);
      const rawApprovals = (Array.isArray(data.approvals) ? data.approvals : []).filter(a => object(a) && typeof a.id === 'string');
      promotions = new Map(mapped.map(p => [p.id, p]));
      approvals = new Map(rawApprovals.map(a => [a.id, a]));
      generation = expected;
      return { promotions: mapped, approvals: rawApprovals.map(a => isInboxSwarmCard(a.kind)
        // 群研卡：卡面字段原样交给 SwarmCard；effects 只留服务端给的人话（lines）
        ? { ...a, state: a.sent ? 'indeterminate' as const : a.state, effects: effects((a as { lines?: unknown }).lines), swarm: { kind: a.kind, data: (Array.isArray(a.effects) && object(a.effects[0]) ? a.effects[0] : {}) as Record<string, any> } }
        : ({ ...a, state: a.sent ? 'indeterminate' as const : a.state, effects: effects(a.effects), ...(a.kind === 'question' ? (() => { const questions = nativeQuestions(a.effects); return questions ? { questions } : { ask: askOf((a as { question?: unknown }).question) ?? { multi: false, candidates: [] } }; })() : {}) })) };
    },
    async decidePromotion(id, decision) {
      current();
      if (!promotions.has(id)) throw unavailable();
      await ports.decide('promotion', id, decision);
      current();
    },
    async decideApproval(id, decision, answers) {
      current();
      const entry = approvals.get(id);
      if (!entry || entry.state !== 'pending' || entry.sent || (entry.kind === 'question' && decision === 'approve' && answers === undefined)) throw unavailable();
      // 委托结果卡：采用 / 不采用走委托接口（带结果版本，版本不符服务端 409）
      if (entry.kind === 'delegation_result') {
        const r = (Array.isArray(entry.effects) ? entry.effects[0] : null) as { delegationId?: string; version?: number } | null;
        if (!r?.delegationId) throw unavailable();
        await ports.api(`/v1/delegations/${r.delegationId}/decide`, { decision: decision === 'approve' ? 'adopt' : 'dismiss', ...(r.version ? { resultVersion: r.version } : {}) });
        current(); return;
      }
      // Keep labels, ordering and whitespace intact; the native decision API validates the answers.
      await ports.decide('approval', id, { decision, scope: 'once', ...(answers === undefined ? {} : { answers }) });
      current();
    },
    // 助手提问卡：POST /v1/kernel/approvals/:id/answer，回答续接原任务；重复提交服务端返回 repeated，不会重复续接
    async answer(id, body) {
      current();
      const entry = approvals.get(id);
      if (!entry || entry.state !== 'pending' || entry.kind !== 'question') throw unavailable();
      await ports.api(`/v1/kernel/approvals/${encodeURIComponent(id)}/answer`, body);
      current();
    },
    async evidence(ref) {
      const p = source(ref, 'evidence');
      if (!p || !/^event:[1-9][0-9]{0,15}$/.test(ref) || !Number.isSafeInteger(Number(ref.slice(6)))) throw unavailable();
      const value = await ports.api(`/v1/promotions/${encodeURIComponent(p.id)}/evidence/${ref.slice(6)}`);
      current();
      if (value.ref !== ref || !object(value.event) || typeof value.event.at !== 'string' || value.event.dossierId !== p.source.dossierId || value.event.runId !== p.source.runId) throw unavailable();
      const event = value.event, payload = event.payload;
      const text = typeof payload === 'string' ? payload : object(payload) ? [payload.text, payload.message, payload.summary].find(v => typeof v === 'string') : undefined;
      return { ref, kind: event.kind === 'message' ? '来源对话' : '来源记录', title: p.source.dossierTitle + (event.action ? ' · ' + event.action : ''), quote: text ?? JSON.stringify(payload, null, 2), at: event.at } satisfies EvidenceView;
    },
    async superseded(id) {
      const p = source(id, 'supersedes');
      if (!p) return null;
      let value: unknown;
      try { value = await ports.api(`/v1/promotions/${encodeURIComponent(p.id)}/superseded/${encodeURIComponent(id)}`); }
      catch { current(); return null; }
      current();
      if (!object(value) || value.id !== id || !p.items.some(i => i.supersedes === id && i.key === value.key) || !('value' in value)) throw unavailable();
      return { id:value.id, key:value.key, value:value.value };
    },
  };
}
export const liveInboxAdapter = createLiveInboxAdapter();

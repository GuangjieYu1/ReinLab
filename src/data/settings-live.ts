// 设置总控 · 模型、内置轻量网关、主机开源依赖、外部集成、花费与存储。
// key 只进不出：页面只发不读。
import type {
  GatewayStatus,
  ModelSettings,
  Provider,
  ProviderCreate,
  ProviderPatch,
  ProviderTestResult,
  QuotaResult,
  UsageQuery,
  UsageSummary,
} from '../../packages/contracts/src/settings';
import type {
  ActionResult,
  CleanInput,
  CleanResult,
  DepAction,
  DepConfig,
  DepId,
  Dependencies,
  Dependency,
  InfraBaseline,
  InfraLogs,
  Integration,
  IntegrationId,
  Integrations,
  StorageView,
} from '../../packages/contracts/src/infra';
import { request } from './research-live';

export type SettingsAdapter = {
  load(): Promise<{ settings: ModelSettings; fallback: boolean }>;
  addProvider(body: ProviderCreate): Promise<Provider>;
  patchProvider(id: string, body: ProviderPatch): Promise<Provider>;
  removeProvider(id: string): Promise<void>;
  fetchProviderModels(id: string): Promise<{ id: string; name: string }[]>;
  addProviderModels(id: string, models: { id: string; name?: string }[]): Promise<{ added: number }>;
  testProvider(id: string, model: string): Promise<ProviderTestResult>;
  setDefault(model: string): Promise<void>;
  setRole(bench: string, role: string, model: string | null): Promise<void>;
  gatewayStatus(): Promise<GatewayStatus>;
  probeQuota(id: string): Promise<QuotaResult>;
  usageSummary(query: Partial<UsageQuery>): Promise<UsageSummary>;
  dependencies(recheck?: boolean): Promise<Dependencies>;
  saveDepConfig(id: DepId, config: DepConfig): Promise<Dependency>;
  runDepAction(id: DepId, action: DepAction): Promise<ActionResult>;
  depLogs(id: DepId, lines?: number): Promise<InfraLogs>;
  baseline(): Promise<InfraBaseline>;
  integrations(): Promise<Integrations>;
  testIntegration(id: IntegrationId): Promise<Integration>;
  storage(): Promise<StorageView>;
  cleanStorage(kind: CleanInput['kind']): Promise<CleanResult>;
};

type Legacy = { default: string; groups: { provider: string; label: string; models: { id: string; label: string; reasoning: boolean }[] }[] };
const LEGACY_ROLES = [
  { bench: 'creative', role: 'advisor', label: '创作 · 设定顾问' },
  { bench: 'creative', role: 'writer', label: '创作 · 写作助手' },
  { bench: 'creative', role: 'director', label: '创作 · 分镜导演' },
];

async function legacy(): Promise<ModelSettings> {
  const [m, p] = await Promise.all([
    request('GET', '/v1/kernel/models') as Promise<Legacy>,
    (request('GET', '/v1/kernel/model-prefs?bench=creative') as Promise<{ prefs: Record<string, string> }>).catch(() => ({ prefs: {} as Record<string, string> })),
  ]);
  const g = m.groups[0];
  const pid = g?.provider ?? 'deepseek-official';
  return {
    default: `${pid}/${m.default}`,
    providers: m.groups.map(x => ({
      id: x.provider,
      label: x.label,
      api: 'anthropic-messages',
      baseURL: 'https://api.deepseek.com/anthropic',
      source: 'local_env',
      enabled: true,
      priority: 100,
      fallbackProviderId: null,
      quotaConfig: { probeKind: 'none' },
      keyState: 'set',
      keyHint: null,
      models: x.models.map(y => ({ id: y.id, name: y.label, contextWindow: null, vision: false, reasoning: y.reasoning, price: null })),
    })),
    roles: LEGACY_ROLES.map(r => ({ ...r, needsVision: false, model: p.prefs[r.role] ? `${pid}/${p.prefs[r.role]}` : null })),
  };
}

const notFound = (e: unknown) => {
  const x = e as { status?: number; code?: string; message?: string };
  return x.status === 404 || x.code === 'NOT_FOUND' || /404|Not Found/i.test(x.message ?? '');
};
const bare = (ref: string) => ref.slice(ref.indexOf('/') + 1);

export function createSettingsAdapter(): SettingsAdapter {
  let fallback = false;
  return {
    async load() {
      try {
        const settings = (await request('GET', '/v1/settings/models')) as ModelSettings;
        fallback = false;
        return { settings, fallback };
      } catch (e) {
        if (!notFound(e)) throw e;
        fallback = true;
        return { settings: await legacy(), fallback };
      }
    },
    addProvider: body => request('POST', '/v1/settings/providers', body) as Promise<Provider>,
    patchProvider: (id, body) => request('PATCH', `/v1/settings/providers/${encodeURIComponent(id)}`, body) as Promise<Provider>,
    removeProvider: async id => { await request('DELETE', `/v1/settings/providers/${encodeURIComponent(id)}`); },
    fetchProviderModels: async id => {
      const res = (await request('GET', `/v1/settings/providers/${encodeURIComponent(id)}/models`)) as { models: { id: string; name: string }[] };
      return res.models ?? [];
    },
    addProviderModels: (id, models) => request('POST', `/v1/settings/providers/${encodeURIComponent(id)}/models`, { models }) as Promise<{ added: number }>,
    testProvider: (id, model) => request('POST', `/v1/settings/providers/${encodeURIComponent(id)}/test`, { model }) as Promise<ProviderTestResult>,
    async setDefault(model) {
      if (fallback) throw new Error('默认模型要等后端新接口上线才能改。');
      await request('PUT', '/v1/settings/default-model', { model });
    },
    async setRole(bench, role, model) {
      if (fallback) {
        if (bench !== 'creative' || !model) throw new Error('这一项要等后端新接口上线才能改。');
        await request('PUT', '/v1/kernel/model-prefs', { role, model: bare(model) });
        return;
      }
      await request('PUT', '/v1/settings/role-model', { bench, role, model });
    },
    gatewayStatus: () => request('GET', '/v1/settings/gateway/status') as Promise<GatewayStatus>,
    probeQuota: id => request('POST', `/v1/settings/providers/${encodeURIComponent(id)}/quota`, {}) as Promise<QuotaResult>,
    usageSummary: query => {
      const sp = new URLSearchParams();
      if (query.range) sp.set('range', query.range);
      if (query.groupBy) sp.set('groupBy', query.groupBy);
      return request('GET', `/v1/settings/usage/summary?${sp.toString()}`) as Promise<UsageSummary>;
    },
    dependencies: recheck => request('GET', recheck ? '/v1/infra/dependencies?recheck=1' : '/v1/infra/dependencies') as Promise<Dependencies>,
    saveDepConfig: (id, config) => request('PUT', `/v1/infra/dependencies/${encodeURIComponent(id)}/config`, config) as Promise<Dependency>,
    runDepAction: (id, action) => request('POST', `/v1/infra/dependencies/${encodeURIComponent(id)}/action`, { action }) as Promise<ActionResult>,
    depLogs: (id, lines = 80) => request('GET', `/v1/infra/dependencies/${encodeURIComponent(id)}/logs?lines=${lines}`) as Promise<InfraLogs>,
    baseline: () => request('GET', '/v1/infra/baseline') as Promise<InfraBaseline>,
    integrations: () => request('GET', '/v1/infra/integrations') as Promise<Integrations>,
    testIntegration: id => request('POST', `/v1/infra/integrations/${encodeURIComponent(id)}/test`, {}) as Promise<Integration>,
    storage: () => request('GET', '/v1/infra/storage') as Promise<StorageView>,
    cleanStorage: kind => request('POST', '/v1/infra/storage/clean', { kind, confirm: true }) as Promise<CleanResult>,
  };
}

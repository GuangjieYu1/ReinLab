// 设置 · 模型（design/prd/39-settings-models-brief.md）。key 只进不出：页面只发不读。
import type { ModelSettings, Provider, ProviderCreate, ProviderPatch, ProviderTestResult } from '../../packages/contracts/src/settings';
import { request } from './research-live';

export type SettingsAdapter = {
  /** fallback=true：新接口还没上线，用旧的 /v1/kernel/models 拼出来，只读。 */
  load(): Promise<{ settings: ModelSettings; fallback: boolean }>;
  addProvider(body: ProviderCreate): Promise<Provider>;
  patchProvider(id: string, body: ProviderPatch): Promise<Provider>;
  removeProvider(id: string): Promise<void>;
  testProvider(id: string, model: string): Promise<ProviderTestResult>;
  setDefault(model: string): Promise<void>;
  setRole(bench: string, role: string, model: string | null): Promise<void>;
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
    providers: m.groups.map(x => ({ id: x.provider, label: x.label, api: 'anthropic-messages', baseURL: 'https://api.deepseek.com/anthropic', source: 'local_env', keyState: 'set', keyHint: null,
      models: x.models.map(y => ({ id: y.id, name: y.label, contextWindow: null, vision: false, reasoning: y.reasoning, price: null })) })),
    roles: LEGACY_ROLES.map(r => ({ ...r, needsVision: false, model: p.prefs[r.role] ? `${pid}/${p.prefs[r.role]}` : null })),
  };
}

const notFound = (e: unknown) => { const x = e as { status?: number; code?: string; message?: string }; return x.status === 404 || x.code === 'NOT_FOUND' || /404|Not Found/i.test(x.message ?? ''); };
const bare = (ref: string) => ref.slice(ref.indexOf('/') + 1);

export function createSettingsAdapter(): SettingsAdapter {
  let fallback = false;
  return {
    async load() {
      try { const settings = await request('GET', '/v1/settings/models') as ModelSettings; fallback = false; return { settings, fallback }; }
      catch (e) { if (!notFound(e)) throw e; fallback = true; return { settings: await legacy(), fallback }; }
    },
    addProvider: body => request('POST', '/v1/settings/providers', body) as Promise<Provider>,
    patchProvider: (id, body) => request('PATCH', `/v1/settings/providers/${encodeURIComponent(id)}`, body) as Promise<Provider>,
    removeProvider: async id => { await request('DELETE', `/v1/settings/providers/${encodeURIComponent(id)}`); },
    testProvider: (id, model) => request('POST', `/v1/settings/providers/${encodeURIComponent(id)}/test`, { model }) as Promise<ProviderTestResult>,
    async setDefault(model) { if (fallback) throw new Error('默认模型要等后端新接口上线才能改。'); await request('PUT', '/v1/settings/default-model', { model }); },
    async setRole(bench, role, model) {
      if (fallback) {
        if (bench !== 'creative' || !model) throw new Error('这一项要等后端新接口上线才能改。');
        await request('PUT', '/v1/kernel/model-prefs', { role, model: bare(model) }); return;
      }
      await request('PUT', '/v1/settings/role-model', { bench, role, model });
    },
  };
}

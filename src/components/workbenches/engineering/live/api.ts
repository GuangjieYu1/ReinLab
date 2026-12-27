// Native ReinLab ENGR API client.
// Routes `/api/...` through Vite's same-origin `/engr-api/...` proxy to ENGR gateway (:4230)
// so SSE/long-running DSH calls, cookies, and 04 Verify remote iframes (`/t/...`) stay strictly same-origin.

export function engrApiUrl(path: string): string {
  if (!path) return path;
  if (path.startsWith('/api/')) return `/engr-api${path.slice(4)}`;
  if (path === '/api') return '/engr-api';
  return path;
}

export async function api<T = unknown>(
  path: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  const res = await fetch(engrApiUrl(path), {
    method: opts.method || 'GET',
    headers,
    body,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const errObj = data.error as { message?: string } | string | undefined;
    const msg =
      (typeof data.message === 'string' && data.message) ||
      (typeof errObj === 'string' && errObj) ||
      (errObj && typeof errObj === 'object' && typeof errObj.message === 'string' && errObj.message) ||
      `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as T;
}

export function shortRepoName(name?: string): string {
  return String(name || '').replace(/^borui[a-z]*-/, '');
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

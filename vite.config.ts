import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const SHOWCASE_ENV_PATH = join(homedir(), '.local', 'state', 'reinlab', 'tour-showcase.env');
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function readShowcaseEnv(): { email: string; password: string } | null {
  try {
    const raw = readFileSync(SHOWCASE_ENV_PATH, 'utf8');
    const kv: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      let v = trimmed.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      kv[k] = v;
    }
    const email = kv.TOUR_EMAIL || kv.TOUR_USERNAME || '';
    const password = kv.TOUR_PASSWORD || '';
    return email && password ? { email, password } : null;
  } catch {
    return null;
  }
}

/**
 * Localhost-only Vite dev middleware for Walkthrough v3 live showcase login.
 * Reads Account B (JakeMiler) credentials in-memory from ~/.local/state/reinlab/tour-showcase.env
 * (0600, outside repo), exchanges them with REINLAB_BACKEND_ORIGIN /auth/login, and relays the
 * HttpOnly session cookie back to the browser — zero secrets in git or frontend bundles.
 */
function tourShowcaseAuthPlugin(): Plugin {
  return {
    name: 'reinlab-tour-showcase-auth',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0];
        if (pathname !== '/__tour/login-showcase') {
          next();
          return;
        }
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ code: 'METHOD_NOT_ALLOWED' }));
          return;
        }
        const remote = req.socket.remoteAddress ?? '';
        if (!LOOPBACK_ADDRS.has(remote) || req.headers['x-reinlab-csrf'] !== '1') {
          res.statusCode = 403;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ code: 'FORBIDDEN' }));
          return;
        }
        const creds = readShowcaseEnv();
        if (!creds) {
          res.statusCode = 503;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ code: 'SHOWCASE_ENV_MISSING', message: 'Local tour showcase credentials not configured.' }));
          return;
        }
        const backendOrigin = (process.env.REINLAB_BACKEND_ORIGIN ?? 'http://127.0.0.1:3001').replace(/\/+$/, '');
        void fetch(`${backendOrigin}/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: backendOrigin,
          },
          body: JSON.stringify({ email: creds.email, password: creds.password }),
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        })
          .then(async (upstream) => {
            const setCookies =
              typeof upstream.headers.getSetCookie === 'function'
                ? upstream.headers.getSetCookie()
                : upstream.headers.get('set-cookie')
                  ? [upstream.headers.get('set-cookie')!]
                  : [];
            if (setCookies.length > 0) {
              res.setHeader('set-cookie', setCookies);
            }
            const body = await upstream.text();
            res.statusCode = upstream.status;
            res.setHeader('cache-control', 'no-store');
            res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/json');
            res.end(body);
          })
          .catch(() => {
            res.statusCode = 502;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ code: 'BACKEND_UNAVAILABLE' }));
          });
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tourShowcaseAuthPlugin()],
  define: {
    'process.env.IS_PREACT': JSON.stringify('false'),
  },
  ...(process.env.VITE_CACHE_DIR ? { cacheDir: process.env.VITE_CACHE_DIR } : {}),
  resolve: { dedupe: ['react', 'react-dom'] },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/backend': {
        target: process.env.REINLAB_BACKEND_ORIGIN ?? 'http://127.0.0.1:3001',
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
        rewrite: (path) => path.replace(/^\/backend/, ''),
      },
      '/engr-api': {
        target: process.env.REINLAB_ENGR_ORIGIN ?? 'http://127.0.0.1:4230',
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
        rewrite: (path) => path.replace(/^\/engr-api/, '/api'),
      },
      '/t/': {
        target: process.env.REINLAB_ENGR_ORIGIN ?? 'http://127.0.0.1:4230',
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
      },
      '/s/': {
        target: process.env.REINLAB_ENGR_ORIGIN ?? 'http://127.0.0.1:4230',
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
      },
      '/admin/': {
        target: process.env.REINLAB_ENGR_ORIGIN ?? 'http://127.0.0.1:4230',
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
      },
      '/mall/': {
        target: process.env.REINLAB_ENGR_ORIGIN ?? 'http://127.0.0.1:4230',
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
      },
      '/store/': {
        target: process.env.REINLAB_ENGR_ORIGIN ?? 'http://127.0.0.1:4230',
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
      },
      '/supplier/': {
        target: process.env.REINLAB_ENGR_ORIGIN ?? 'http://127.0.0.1:4230',
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (['/node_modules/react/', '/node_modules/react-dom/', '/node_modules/scheduler/'].some(name => id.includes(name))) return 'react-runtime';
        },
      },
    },
  },
});

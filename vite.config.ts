import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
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

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/**
 * Dev: Vite serves the UI and proxies /api to the refund agent, so the
 * browser sees one origin and the session cookie is first-party (in
 * production Caddy does the same, §2).
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    port: Number(process.env.REFUND_CHAT_PORT ?? 5174),
    proxy: {
      '/api': {
        target: process.env.REFUND_AGENT_URL ?? 'http://127.0.0.1:8082',
        changeOrigin: false,
      },
    },
  },
  build: { sourcemap: true },
});

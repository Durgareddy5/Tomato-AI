import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/**
 * Dev: Vite serves the console and proxies /api to the control plane, so the
 * browser sees one origin and the session cookie is first-party; /v1 goes to
 * the gateway, so the "try it" command shown with a new key works as it will
 * behind Caddy. In production Caddy serves the built files under /admin, and
 * /api and /v1 on the same host (§2), hence the base path of the build.
 */
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/admin/' : '/',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    port: Number(process.env.ADMIN_UI_PORT ?? 5173),
    proxy: {
      '/api': {
        target: process.env.CONTROL_PLANE_URL ?? 'http://127.0.0.1:8081',
        changeOrigin: false,
      },
      '/v1': {
        target: process.env.GATEWAY_URL ?? 'http://127.0.0.1:8080',
        changeOrigin: false,
      },
    },
  },
  build: {
    sourcemap: true,
    rollupOptions: {
      output: {
        // Charts are the heaviest dependency: their own chunk, cached apart from the app.
        manualChunks: (id) =>
          id.includes('node_modules/recharts') || id.includes('node_modules/d3-')
            ? 'charts'
            : undefined,
      },
    },
  },
}));

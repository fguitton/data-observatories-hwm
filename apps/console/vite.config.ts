import tailwindcss from '@tailwindcss/vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import viteReact from '@vitejs/plugin-react';
import { nitro } from 'nitro/vite';
import { defineConfig } from 'vite';

// The console is a plain client of the facility API. In development Vite proxies the API paths so the
// session cookie is same-origin; in production `server/middleware/proxy.ts` does the same at run time.
const api = process.env.HWM_API ?? 'http://127.0.0.1:8080';
const proxied = ['/api', '/auth', '/oauth'];

export default defineConfig({
  server: {
    port: 3000,
    strictPort: true,
    proxy: Object.fromEntries(proxied.map((p) => [p, { target: api, changeOrigin: false, ws: false }]))
  },
  resolve: { tsconfigPaths: true },
  plugins: [tanstackStart(), nitro({ serverDir: './server' }), viteReact(), tailwindcss()]
});

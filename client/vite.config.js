import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// VITE_API_TARGET points the dev proxy at another server (e.g. a scratch one); default is the live server.
// A scratch server needs ALLOWED_ORIGINS=http://127.0.0.1:<vite port> (VITE_PORT) or its writes are refused with 403.
const api = process.env.VITE_API_TARGET || 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: parseInt(process.env.VITE_PORT, 10) || 5173,
    strictPort: true,
    proxy: {
      '/api': { target: api, changeOrigin: true },
      '/ws': { target: api.replace(/^http/, 'ws'), ws: true, changeOrigin: true },
      '/partner': { target: api, changeOrigin: true },
    },
  },
});

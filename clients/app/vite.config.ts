import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The node's REST and RPC are proxied through the dev server rather than called
 * directly, so development does not depend on the node having CORS opened up.
 * A node that has to disable CORS to be usable is a node somebody will
 * eventually expose that way in production.
 */
export default defineConfig({
  // Served under a path behind one origin, so every emitted asset URL has to
  // carry that path. Without this the bundle asks for /assets/... at the root
  // and gets the site's 404 instead of its own JavaScript.
  base: '/app/',
  plugins: [react()],
  server: {
    port: 5377,
    // The self-custody terms are read from the chain's own source (TakeKey.tsx).
    fs: { allow: ['..', '../../x/selfcustody/types'] },
    proxy: {
      // The account services, shared by every Yamale app, reached as in production.
      '/api/custodian': { target: process.env.YAMALE_ACCOUNTS ?? 'https://pay.yamaletech.com', changeOrigin: true },
      '/api/recovery': { target: process.env.YAMALE_ACCOUNTS ?? 'https://pay.yamaletech.com', changeOrigin: true },
      '/api/accounts': { target: process.env.YAMALE_ACCOUNTS ?? 'https://pay.yamaletech.com', changeOrigin: true },
      '/api/rest': {
        target: process.env.YAMALE_REST ?? 'http://localhost:1317',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/rest/, ''),
      },
      '/api/rpc': {
        target: process.env.YAMALE_RPC ?? 'http://localhost:26657',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/rpc/, ''),
      },
    },
  },
});

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The jewel app, served at the root of its own host (traceability.yamaletech.com),
 * so `base` is '/' and the certificate card's path /j/<jeweler>/<jewel> is a
 * real path, not a fragment: the fragment is reserved for claim keys.
 *
 * Everything the app talks to is proxied under /api, as it will be in
 * production, so the browser never needs CORS and the claim key in a
 * fragment never meets a cross-origin request.
 */
const strip = (prefix: string) => (path: string) => path.replace(new RegExp(`^${prefix}`), '');

// Every signature names the chain, and the app falls back to the local one. A
// build without VITE_CHAIN_ID looks right and signs nothing the network accepts:
// it was online for 20 hours on 2026-12-23. deploy/yamale-us/traceability sets it.
export default defineConfig(({ command }) => {
  if (command === 'build' && !process.env.VITE_CHAIN_ID) {
    throw new Error('set VITE_CHAIN_ID (yamale-devnet-2 for the public site): a build must name its chain');
  }
  return {
  base: '/',
  plugins: [react()],
  server: {
    port: 5390,
    proxy: {
      '/api/rpc': { target: process.env.YAMALE_RPC ?? 'http://127.0.0.1:26957', changeOrigin: true, rewrite: strip('/api/rpc') },
      '/api/traceability': { target: process.env.TRACEABILITY_API ?? 'http://127.0.0.1:8095', changeOrigin: true, rewrite: strip('/api/traceability') },
      // The accounts API is served by the same process as the traceability API.
      '/api/accounts': { target: process.env.TRACEABILITY_API ?? 'http://127.0.0.1:8095', changeOrigin: true, rewrite: strip('/api/accounts') },
      '/api/custodian': { target: process.env.YAMALE_CUSTODIAN ?? 'http://127.0.0.1:8099', changeOrigin: true, rewrite: strip('/api/custodian') },
      '/api/recovery': { target: process.env.YAMALE_RECOVERY ?? 'http://127.0.0.1:8100', changeOrigin: true, rewrite: strip('/api/recovery') },
    },
  },
  };
});

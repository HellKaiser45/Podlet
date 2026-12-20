import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';
import devtools from 'solid-devtools/vite';
import { prodConfig } from '@podlet/config';



// VITE_API_URL='' is the default: relative paths, served same-origin. Native
// dev goes through the proxy below, so remote machines reach the stack with no
// CORS involved.
const apiUrl = 'VITE_API_URL' in process.env
  ? process.env.VITE_API_URL!
  : '';

export default defineConfig(({ command }) => ({
  plugins: [
    ...(command === 'serve' ? [devtools()] : []),
    solidPlugin(),
    tailwindcss(),
  ],
  server: {
    port: prodConfig.webPort,
    // Follows config.server.host instead of binding all interfaces.
    host: prodConfig.host,
    // Relay API calls to the gateway server-side (dev server only — the
    // `server` block is ignored by `vite build`).
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${prodConfig.port}`,
        changeOrigin: true,
        secure: false,
        // SSE streams can be silent between heartbeats; 0 disables the proxy's
        // incoming-socket and outgoing-request timeouts so it never cuts them.
        timeout: 0,
        proxyTimeout: 0,
      },
    },
  },
  build: {
    target: 'esnext',
  },
  define: {
    'process.env.API_URL': JSON.stringify(apiUrl),
    'import.meta.env.VITE_API_URL': JSON.stringify(apiUrl),
  }
}));

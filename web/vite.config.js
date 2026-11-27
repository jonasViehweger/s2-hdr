import { defineConfig } from 'vite';
import authProxy from '../proxy/worker.js';

// The login proxy (../proxy/worker.js, a Cloudflare Worker in production) runs inside the dev
// server under /cdse-auth, so development exercises the same code. See src/auth.js.
const devAuthProxy = {
  name: 'cdse-auth-proxy',
  configureServer(server) {
    server.middlewares.use('/cdse-auth', async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const origin = `http://${req.headers.host}`;
        const request = new Request(new URL(req.originalUrl, origin), {
          method: req.method,
          headers: Object.entries(req.headers).filter(([, v]) => typeof v === 'string'),
          body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
        });
        const response = await authProxy.fetch(request, { ALLOWED_ORIGINS: origin });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'proxy_error', error_description: String(e.message ?? e) }));
      }
    });
  },
};

export default defineConfig({
  plugins: [devAuthProxy],
  server: { port: 1410, strictPort: true },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['./src/wasm/jxl_enc.js'] },
});

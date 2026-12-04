import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import authProxy from '../proxy/worker.js';

const LOG_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../logs/s2-hdr.jsonl');
function writeLogLine(entry) {
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`);
  } catch { /* ignore disk write failures in dev */ }
}

// The login proxy (../proxy/worker.js, a Cloudflare Worker in production) runs inside the dev
// server under /cdse-auth, so development exercises the same code. See src/auth.js.
const devAuthProxy = {
  name: 'cdse-auth-proxy',
  configureServer(server) {
    // Dev-only client log sink -> ../logs/s2-hdr.jsonl (for post-run debugging; never in production).
    server.middlewares.use('/__log', async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
      try {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > 256 * 1024) { res.writeHead(413); res.end(); return; }
          chunks.push(c);
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const entries = Array.isArray(payload) ? payload : [payload];
        for (const e of entries) {
          if (e && typeof e === 'object') writeLogLine({ ...e, serverTs: new Date().toISOString() });
        }
        res.writeHead(204);
        res.end();
      } catch {
        res.writeHead(400);
        res.end();
      }
    });

    server.middlewares.use('/cdse-auth', async (req, res) => {
      const t0 = Date.now();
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
        // Set-Cookie must stay separate headers (Object.fromEntries would merge them)
        const headers = Object.fromEntries([...response.headers].filter(([k]) => k !== 'set-cookie'));
        const cookies = response.headers.getSetCookie();
        if (cookies.length) headers['set-cookie'] = cookies;
        writeLogLine({
          ts: new Date().toISOString(), level: response.status >= 400 ? 'warn' : 'info',
          scope: 'auth-proxy', msg: `${req.method} ${req.originalUrl} -> ${response.status}`,
          data: { status: response.status, ms: Date.now() - t0 },
        });
        res.writeHead(response.status, headers);
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch (e) {
        writeLogLine({
          ts: new Date().toISOString(), level: 'error', scope: 'auth-proxy',
          msg: `${req.method} ${req.originalUrl} -> 502`,
          data: { ms: Date.now() - t0, error: String(e.message ?? e) },
        });
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'proxy_error', error_description: String(e.message ?? e) }));
      }
    });
  },
};

export default defineConfig({
  plugins: [devAuthProxy],
  // drop oidc-client from the bundle (see src/oidc-client-stub.js)
  resolve: { alias: { 'oidc-client': new URL('./src/oidc-client-stub.js', import.meta.url).pathname } },
  server: { port: 1410, strictPort: true },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['./src/wasm/jxl_enc.js'] },
});

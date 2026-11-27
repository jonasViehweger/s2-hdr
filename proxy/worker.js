// Login proxy for the s2-hdr web app (Cloudflare Worker).
//
// CDSE's Keycloak rejects browser requests from origins it doesn't know (403 "Invalid origin")
// on the device, token and logout endpoints. This forwards exactly those three, without the
// Origin header, and adds CORS headers for our own site. It stores nothing and holds no secret:
// requests carry only the public client id, device codes and the user's own refresh token.
//
// Guard rails so it isn't an open relay:
// - fixed targets (no URL from the request), POST with a form body only;
// - only the configured public client id;
// - CORS only for ALLOWED_ORIGINS (comma-separated, e.g. "https://example.org,http://localhost:1410").
//   Non-browser callers could still use it, but they could talk to CDSE directly anyway.
//
// Routes: POST /cdse-auth/device, /cdse-auth/token, /cdse-auth/logout. In production the same Worker
// serves the built site (web/dist) as static assets; only /cdse-auth/* reaches this code
// (run_worker_first in web/wrangler.toml), anything else is handed to the assets as a fallback.

const KEYCLOAK = 'https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect';
const TARGETS = { device: `${KEYCLOAK}/auth/device`, token: `${KEYCLOAK}/token`, logout: `${KEYCLOAK}/logout` };
// CDSE's default openEO client (GET /credentials/oidc on openeo.dataspace.copernicus.eu)
const DEFAULT_CLIENT_ID = 'sh-b1c3a958-52d4-40fe-a333-153595d1c71e';
const MAX_BODY = 16 * 1024;

const PREFIX = '/cdse-auth/';

export default {
  async fetch(request, env = {}) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith(PREFIX)) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    }
    const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const origin = request.headers.get('Origin');
    const cors = origin && allowed.includes(origin)
      ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
      : {};
    const reply = (status, body) => new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors },
    });

    if (origin && !cors['Access-Control-Allow-Origin']) return reply(403, { error: 'origin_not_allowed' });
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        },
      });
    }
    const target = Object.hasOwn(TARGETS, pathname.slice(PREFIX.length)) ? TARGETS[pathname.slice(PREFIX.length)] : null;
    if (!target) return reply(404, { error: 'not_found' });
    if (request.method !== 'POST') return reply(405, { error: 'method_not_allowed' });
    if (!(request.headers.get('Content-Type') ?? '').startsWith('application/x-www-form-urlencoded')) {
      return reply(415, { error: 'form_body_required' });
    }
    const text = await request.text();
    if (text.length > MAX_BODY) return reply(413, { error: 'body_too_large' });
    const form = new URLSearchParams(text);
    if (form.get('client_id') !== (env.CLIENT_ID ?? DEFAULT_CLIENT_ID)) return reply(400, { error: 'unknown_client' });

    const upstream = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form,
    });
    // pass the status and body through (errors like authorization_pending are part of the flow)
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json',
        'Cache-Control': 'no-store',
        ...cors,
      },
    });
  },
};

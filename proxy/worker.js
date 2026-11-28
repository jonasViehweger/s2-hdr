// Login proxy for the s2-hdr web app (Cloudflare Worker, same origin as the site).
//
// CDSE's Keycloak rejects browser requests from origins it doesn't know (403 "Invalid origin")
// on the device, token and logout endpoints, so the page talks to these routes instead and the
// Worker calls Keycloak server-side. It holds no secret and stores nothing itself.
//
// The refresh token never reaches page scripts: the Worker keeps it in an HttpOnly, Secure,
// SameSite=Strict cookie scoped to /cdse-auth/, and the page only ever holds short-lived access
// tokens (~10 min). A second, readable cookie (`s2hdr_li=1`, no token in it) tells the page that
// there is a session to resume.
//
// Routes (POST, form body, only from ALLOWED_ORIGINS, only the configured public client id):
//   /cdse-auth/device   start a device login              -> Keycloak's device response
//   /cdse-auth/token    poll with device_code + verifier  -> access token; sets the cookies
//   /cdse-auth/refresh  new access token from the cookie  -> access token; rotates the cookie
//   /cdse-auth/logout   end the CDSE session, clear the cookies
// In production the same Worker serves the built site (web/dist) as static assets; only
// /cdse-auth/* reaches this code (run_worker_first in web/wrangler.toml).

const KEYCLOAK = 'https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect';
const DEVICE_URL = `${KEYCLOAK}/auth/device`;
const TOKEN_URL = `${KEYCLOAK}/token`;
const LOGOUT_URL = `${KEYCLOAK}/logout`;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
// CDSE's default openEO client (GET /credentials/oidc on openeo.dataspace.copernicus.eu)
const DEFAULT_CLIENT_ID = 'sh-b1c3a958-52d4-40fe-a333-153595d1c71e';
const PREFIX = '/cdse-auth/';
const MAX_BODY = 16 * 1024;
// Offline refresh tokens report refresh_expires_in = 0 (no expiry): keep the cookie this long.
const DEFAULT_SESSION_S = 30 * 24 * 3600;

const json = (status, body, cookies = []) => {
  const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(body == null ? null : JSON.stringify(body), { status, headers });
};

function readCookie(request, name) {
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** Cookie names and attributes; `__Secure-` and `Secure` need https (not plain-http dev). */
function cookieJar(url) {
  const secure = url.protocol === 'https:';
  const rt = secure ? '__Secure-s2hdr_rt' : 's2hdr_rt';
  const attrs = (path, httpOnly) => `Path=${path}; SameSite=Strict${secure ? '; Secure' : ''}${httpOnly ? '; HttpOnly' : ''}`;
  return {
    rt,
    set(refreshToken, maxAge) {
      return [
        `${rt}=${refreshToken}; Max-Age=${maxAge}; ${attrs(PREFIX, true)}`,
        `s2hdr_li=1; Max-Age=${maxAge}; ${attrs('/', false)}`,
      ];
    },
    clear() {
      return [`${rt}=; Max-Age=0; ${attrs(PREFIX, true)}`, `s2hdr_li=; Max-Age=0; ${attrs('/', false)}`];
    },
  };
}

async function keycloak(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

/** Token response for the page: the refresh token goes into the cookie instead. */
function tokenReply({ status, body }, jar) {
  if (status !== 200) return json(status, body, body.error === 'invalid_grant' ? jar.clear() : []);
  const { refresh_token: rt, refresh_expires_in: rtExpires, ...rest } = body;
  if (!rt) return json(502, { error: 'no_refresh_token' });
  return json(200, rest, jar.set(rt, rtExpires > 0 ? rtExpires : DEFAULT_SESSION_S));
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(PREFIX)) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    }
    // Browsers send Origin on every POST; requiring a known one blocks other sites (CSRF) and
    // casual reuse of the proxy. (A non-browser caller can fake it, but gains nothing it
    // couldn't get from CDSE directly.)
    const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!allowed.includes(request.headers.get('Origin'))) return json(403, { error: 'origin_not_allowed' });
    if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    if (!(request.headers.get('Content-Type') ?? '').startsWith('application/x-www-form-urlencoded')) {
      return json(415, { error: 'form_body_required' });
    }
    const text = await request.text();
    if (text.length > MAX_BODY) return json(413, { error: 'body_too_large' });
    const form = new URLSearchParams(text);
    const clientId = env.CLIENT_ID ?? DEFAULT_CLIENT_ID;
    if (form.get('client_id') !== clientId) return json(400, { error: 'unknown_client' });

    const jar = cookieJar(url);
    const route = url.pathname.slice(PREFIX.length);

    if (route === 'device') {
      const r = await keycloak(DEVICE_URL, {
        client_id: clientId,
        scope: form.get('scope') ?? 'openid',
        code_challenge: form.get('code_challenge') ?? '',
        code_challenge_method: 'S256',
      });
      return json(r.status, r.body);
    }
    if (route === 'token') {
      return tokenReply(await keycloak(TOKEN_URL, {
        grant_type: DEVICE_GRANT,
        client_id: clientId,
        device_code: form.get('device_code') ?? '',
        code_verifier: form.get('code_verifier') ?? '',
      }), jar);
    }
    if (route === 'refresh') {
      const rt = readCookie(request, jar.rt);
      if (!rt) return json(401, { error: 'invalid_grant', error_description: 'no session' });
      return tokenReply(await keycloak(TOKEN_URL, { grant_type: 'refresh_token', client_id: clientId, refresh_token: rt }), jar);
    }
    if (route === 'logout') {
      const rt = readCookie(request, jar.rt);
      if (rt) await keycloak(LOGOUT_URL, { client_id: clientId, refresh_token: rt }).catch(() => {});
      return json(204, null, jar.clear());
    }
    return json(404, { error: 'not_found' });
  },
};

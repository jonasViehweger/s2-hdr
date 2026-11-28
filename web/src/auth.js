// CDSE login via the OAuth device flow (RFC 8628 + PKCE), as the openEO Python client does it.
//
// Why the device flow: the authorisation-code flow needs a redirect URL registered with CDSE's
// default openEO client, and only http://localhost:1410 is. The device flow has no redirect, so
// it works on any domain: the user approves a short code on CDSE's own page while we poll.
//
// Why a proxy: CDSE's Keycloak rejects requests from browser origins it doesn't know
// (403 "Invalid origin"), so the page calls same-origin routes under /cdse-auth/ instead:
// ../proxy/worker.js, which runs in Vite's dev server locally and as the site's Cloudflare
// Worker in production. Once CDSE registers a client of our own for our origin, its id goes
// here and the page can call Keycloak directly.
//
// Tokens: page scripts only ever hold the access token (~10 min, in memory). The refresh token
// lives in an HttpOnly cookie that only the Worker reads, so an injected script can't steal a
// long-lived credential. The readable cookie `s2hdr_li` says whether there's a session to resume.
import { OpenEO } from '@openeo/js-client';
import { BACKEND } from './openeo.js';

const AUTH_PROXY = '/cdse-auth'; // must be same-origin: the session cookie is SameSite=Strict
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const hasSession = () => /(?:^|;\s*)s2hdr_li=1(?:;|$)/.test(document.cookie);

/**
 * CDSE's OIDC provider and its default (public) client, as advertised by the backend.
 * Read from /credentials/oidc directly: js-client's own OIDC support (oidc-client) is stubbed out
 * of the bundle (vite.config.js), so it doesn't list OIDC providers.
 */
async function discover() {
  const con = await OpenEO.connect(BACKEND);
  const res = await fetch(`${con.getBaseUrl()}/credentials/oidc`);
  if (!res.ok) throw new Error(`backend login info: HTTP ${res.status}`);
  for (const p of (await res.json()).providers ?? []) {
    const client = (p.default_clients ?? []).find((c) => c.grant_types?.includes(`${DEVICE_GRANT}+pkce`));
    if (client) return { con, providerId: p.id, clientId: client.id, scope: (p.scopes ?? ['openid']).join(' ') };
  }
  throw new Error('backend offers no OIDC client for the device flow');
}

async function post(path, params, signal) {
  const res = await fetch(`${AUTH_PROXY}/${path}`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error_description ?? body.error ?? `HTTP ${res.status}`);
    err.code = body.error ?? `http_${res.status}`;
    throw err;
  }
  return body;
}

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

function claims(jwt) {
  try {
    return JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return {};
  }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

/**
 * Holds the openEO connection and keeps its token fresh. `onChange(session|null)` fires on
 * login, logout, and when renewal fails (session expired or revoked).
 * A session is `{ con, user }`, as used by the rest of the app.
 */
export class Auth {
  constructor(onChange) {
    this.onChange = onChange;
    this.session = null;
    this.timer = null;
    this.ctx = null; // { con, providerId, clientId, scope }
  }

  async #context() {
    this.ctx ??= await discover();
    return this.ctx;
  }

  /** Log in silently if the session cookie is there. Resolves to the session or null. */
  async resume() {
    if (!hasSession()) return null;
    try {
      await this.#refresh();
      return this.session;
    } catch {
      return null; // expired or revoked: the Worker cleared the cookies
    }
  }

  /**
   * Interactive login. `show({ userCode, url, expiresAt })` is called once CDSE issued a code;
   * the user opens `url` (the code is filled in) and approves. Resolves to the session when
   * they did; rejects on denial, expiry or `signal` abort.
   */
  async login({ show, signal }) {
    const { clientId, scope } = await this.#context();
    const { verifier, challenge } = await pkce();
    const dev = await post('device', {
      client_id: clientId, scope, code_challenge: challenge, code_challenge_method: 'S256',
    }, signal);
    show({
      userCode: dev.user_code,
      url: dev.verification_uri_complete ?? dev.verification_uri,
      expiresAt: Date.now() + dev.expires_in * 1000,
    });
    let interval = (dev.interval ?? 5) * 1000;
    const deadline = Date.now() + dev.expires_in * 1000;
    while (Date.now() < deadline) {
      await sleep(interval, signal);
      try {
        const tok = await post('token', { client_id: clientId, device_code: dev.device_code, code_verifier: verifier }, signal);
        this.#accept(tok);
        return this.session;
      } catch (e) {
        if (e.code === 'authorization_pending') continue;
        if (e.code === 'slow_down') { interval += 5000; continue; }
        if (e.code === 'access_denied') throw new Error('login was declined on the CDSE page');
        if (e.code === 'expired_token') break;
        throw e;
      }
    }
    throw new Error('the login code expired; start again');
  }

  /** End the CDSE session and clear the cookies (best effort), and forget the token here. */
  async logout() {
    const clientId = this.ctx?.clientId;
    this.#clear();
    if (clientId) await post('logout', { client_id: clientId }).catch(() => {});
  }

  async #refresh() {
    const { clientId } = await this.#context();
    this.#accept(await post('refresh', { client_id: clientId }));
  }

  #accept(tok) {
    const { con, providerId } = this.ctx;
    con.setAuthToken('oidc', providerId, tok.access_token);
    const c = claims(tok.id_token ?? tok.access_token);
    const user = c.name ?? c.preferred_username ?? c.email ?? 'CDSE user';
    const had = this.session;
    this.session = { con, user };
    // renew a minute before expiry
    clearTimeout(this.timer);
    const delay = Math.max((tok.expires_in ?? 300) - 60, 15) * 1000;
    this.timer = setTimeout(() => this.#renew(), delay);
    if (!had) this.onChange?.(this.session);
  }

  async #renew(attempt = 0) {
    try {
      await this.#refresh();
    } catch (e) {
      if (e.code === 'invalid_grant' || attempt >= 5) { this.#clear(); return; }
      // network trouble: retry with backoff while the access token may still be valid
      this.timer = setTimeout(() => this.#renew(attempt + 1), 10000 * 2 ** attempt);
    }
  }

  #clear() {
    clearTimeout(this.timer);
    this.ctx?.con.setAuthProvider(null);
    const had = this.session;
    this.session = null;
    if (had) this.onChange?.(null);
  }
}

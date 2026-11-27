// CDSE login via the OAuth device flow (RFC 8628 + PKCE), as the openEO Python client does it.
//
// Why the device flow: the authorisation-code flow needs a redirect URL registered with CDSE's
// default openEO client, and only http://localhost:1410 is. The device flow has no redirect, so
// it works on any domain: the user approves a short code on CDSE's own page while we poll.
//
// Why a proxy: CDSE's Keycloak rejects requests to the device, token and logout endpoints that
// carry a browser Origin it doesn't know (403 "Invalid origin"). They go through a small
// stateless proxy that forwards them without the Origin header: Vite's dev server locally
// (vite.config.js), the Cloudflare Worker in ../proxy in production. Set its URL with
// VITE_AUTH_PROXY (default: same-origin /cdse-auth). Once CDSE registers our origin with a
// client of our own, use its id here and call Keycloak's endpoints directly, without the proxy.
//
// Tokens: the access token (~10 min) stays in memory and is renewed with the refresh token,
// which is kept in localStorage so a reload or a new tab stays logged in.
import { OpenEO } from '@openeo/js-client';
import { BACKEND } from './openeo.js';

export const AUTH_PROXY = (import.meta.env.VITE_AUTH_PROXY ?? '/cdse-auth').replace(/\/$/, '');
const STORE = 's2-hdr.auth';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

// localStorage can be full (it's per origin, shared with whatever else ran on this host:port),
// disabled or blocked; losing it must only cost the "stay logged in" part, never the login.
const store = {
  get() { try { return JSON.parse(localStorage.getItem(STORE) ?? 'null'); } catch { return null; } },
  set(v) { try { localStorage.setItem(STORE, JSON.stringify(v)); return true; } catch { return false; } },
  remove() { try { localStorage.removeItem(STORE); } catch { /* nothing stored then */ } },
};

/** CDSE's OIDC provider and its default (public) client, as advertised by the backend. */
async function discover() {
  const con = await OpenEO.connect(BACKEND);
  const provider = (await con.listAuthProviders()).find((p) => p.getType() === 'oidc');
  if (!provider) throw new Error('backend offers no OIDC provider');
  const client = provider.defaultClients.find((c) => c.grant_types?.includes(`${DEVICE_GRANT}+pkce`));
  if (!client) throw new Error('backend offers no client for the device flow');
  return { con, provider, clientId: client.id, scope: provider.scopes.join(' ') };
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
 * login, logout, and when renewal fails (refresh token expired or revoked).
 * A session is `{ con, user }`, as used by the rest of the app.
 */
export class Auth {
  /** `onWarning(text)` reports problems that don't stop the login (e.g. storage full). */
  constructor(onChange, onWarning) {
    this.onChange = onChange;
    this.onWarning = onWarning;
    this.refreshToken = null;
    this.warnedStorage = false;
    this.session = null;
    this.timer = null;
    this.ctx = null; // { con, provider, clientId, scope }
  }

  async #context() {
    this.ctx ??= await discover();
    return this.ctx;
  }

  /** Log in silently with a stored refresh token. Resolves to the session or null. */
  async resume() {
    const saved = store.get();
    if (!saved?.refresh_token) return null;
    try {
      await this.#refresh(saved.refresh_token);
      return this.session;
    } catch (e) {
      if (e.code === 'invalid_grant') store.remove(); // expired or revoked
      return null;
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
        const tok = await post('token', {
          grant_type: DEVICE_GRANT, client_id: clientId, device_code: dev.device_code, code_verifier: verifier,
        }, signal);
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

  /** Forget the tokens here and end the CDSE session (best effort). */
  async logout() {
    const refreshToken = this.refreshToken;
    this.#clear();
    if (refreshToken && this.ctx) {
      post('logout', { client_id: this.ctx.clientId, refresh_token: refreshToken }).catch(() => {});
    }
  }

  async #refresh(refreshToken) {
    const { clientId } = await this.#context();
    this.#accept(await post('token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken }));
  }

  #accept(tok) {
    const { con, provider } = this.ctx;
    con.setAuthToken('oidc', provider.getProviderId(), tok.access_token);
    this.refreshToken = tok.refresh_token;
    if (!store.set({ refresh_token: tok.refresh_token }) && !this.warnedStorage) {
      this.warnedStorage = true;
      this.onWarning?.("This site's browser storage is full or blocked, so the login can't be " +
        'saved: it lasts until you close or reload this tab.');
    }
    const c = claims(tok.id_token ?? tok.access_token);
    const user = c.name ?? c.preferred_username ?? c.email ?? 'CDSE user';
    const had = this.session;
    this.session = { con, user };
    // renew a minute before expiry; on failure (other than offline) the session ends
    clearTimeout(this.timer);
    const delay = Math.max((tok.expires_in ?? 300) - 60, 15) * 1000;
    this.timer = setTimeout(() => this.#renew(tok.refresh_token), delay);
    if (!had) this.onChange?.(this.session);
  }

  async #renew(refreshToken, attempt = 0) {
    try {
      await this.#refresh(refreshToken);
    } catch (e) {
      if (e.code === 'invalid_grant' || attempt >= 5) { this.#clear(); return; }
      // network trouble: retry with backoff while the access token may still be valid
      this.timer = setTimeout(() => this.#renew(refreshToken, attempt + 1), 10000 * 2 ** attempt);
    }
  }

  #clear() {
    clearTimeout(this.timer);
    this.refreshToken = null;
    store.remove();
    this.ctx?.con.setAuthProvider(null);
    const had = this.session;
    this.session = null;
    if (had) this.onChange?.(null);
  }
}

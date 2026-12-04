// Login tests. Needs a running server for the app (BASE, default http://localhost:1410; use
// `npm run preview:cf` + BASE=http://localhost:8787 to include the production headers/CSP).
//  1. The Worker (../proxy/worker.js) called directly, with CDSE's Keycloak stubbed: guards,
//     refresh token only ever in the HttpOnly cookie, rotation, logout.
//  2. A real device-code request to CDSE through the Worker.
//  3. The page in Chrome with /cdse-auth/* answered by the real Worker code (Keycloak stubbed):
//     login, reload (resume from cookie), the refresh token invisible to scripts, logout, and no
//     Content-Security-Policy violations.
//  4. The real login UI up to CDSE's sign-in form (a human has to approve from there).
// Usage: node test/auth-proxy-test.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import proxy from '../../proxy/worker.js';
import { findChrome } from './chrome.mjs';

const BASE = process.env.BASE ?? 'http://localhost:1410';
const CLIENT = 'sh-b1c3a958-52d4-40fe-a333-153595d1c71e';
const SITE = 'https://hdr.example';
const env = { ALLOWED_ORIGINS: `${SITE},${BASE}` };
const KC = 'https://identity.dataspace.copernicus.eu/';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const form = (o) => new URLSearchParams(o).toString();

// Keycloak stub: `kc` handles calls to CDSE's identity server while set; everything else is real.
const realFetch = globalThis.fetch;
let kc = null;
const kcCalls = [];
globalThis.fetch = async (url, opts) => {
  if (kc && String(url).startsWith(KC)) {
    const params = Object.fromEntries(new URLSearchParams(String(opts.body)));
    kcCalls.push({ path: new URL(url).pathname.split('/').slice(-2).join('/'), params });
    const [status, body] = kc(new URL(url).pathname, params);
    return new Response(body == null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(url, opts);
};
const jwt = (claims) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const tokens = (rt) => ({ access_token: jwt({ name: 'Test User' }), id_token: jwt({ name: 'Test User' }), expires_in: 300, refresh_token: rt, refresh_expires_in: 0 });
let nextRt = 1;
const stubKeycloak = (path, p) => {
  if (path.endsWith('/auth/device')) return [200, { device_code: 'DC', user_code: 'TEST-CODE', verification_uri_complete: 'about:blank#approve', expires_in: 600, interval: 1 }];
  if (path.endsWith('/token') && p.grant_type.endsWith('device_code')) return p.device_code === 'DC' ? [200, tokens(`RT${nextRt++}`)] : [400, { error: 'invalid_grant' }];
  if (path.endsWith('/token') && p.grant_type === 'refresh_token') return p.refresh_token.startsWith('RT') ? [200, tokens(`RT${nextRt++}`)] : [400, { error: 'invalid_grant' }];
  if (path.endsWith('/logout')) return [204, null];
  return [404, { error: 'unexpected' }];
};

const call = (path, { origin = SITE, method = 'POST', body = form({ client_id: CLIENT }), headers = FORM, cookie, base = SITE } = {}) =>
  proxy.fetch(new Request(`${base}/cdse-auth/${path}`, {
    method, body: method === 'POST' ? body : undefined,
    headers: { ...headers, ...(origin && { Origin: origin }), ...(cookie && { Cookie: cookie }) },
  }), env);
const cookiesOf = (r) => r.headers.getSetCookie();

// ---------------------------------------------------------------- 1. Worker unit
kc = stubKeycloak;
let r = await call('device', { origin: 'https://evil.example' });
assert.equal(r.status, 403, 'unknown origin');
r = await call('device', { origin: null });
assert.equal(r.status, 403, 'missing origin');
r = await call('device', { method: 'GET' });
assert.equal(r.status, 405);
r = await call('device', { body: form({ client_id: 'someone-else' }) });
assert.equal(r.status, 400, 'other client ids');
r = await call('userinfo');
assert.equal(r.status, 404, 'unknown route');
r = await call('device', { body: JSON.stringify({ client_id: CLIENT }), headers: { 'Content-Type': 'application/json' } });
assert.equal(r.status, 415);

// token: refresh token goes into the HttpOnly cookie, not the body
r = await call('token', { body: form({ client_id: CLIENT, device_code: 'DC', code_verifier: 'v', grant_type: 'refresh_token', refresh_token: 'RTx' }) });
let j = await r.json();
assert.equal(r.status, 200);
assert.equal(kcCalls.at(-1).params.grant_type, 'urn:ietf:params:oauth:grant-type:device_code', 'grant type is fixed');
assert.ok(j.access_token && !('refresh_token' in j) && !('refresh_expires_in' in j), 'no refresh token in the body');
let [rtCookie, liCookie] = cookiesOf(r);
assert.match(rtCookie, /^__Secure-s2hdr_rt=RT1; Max-Age=2592000; Path=\/cdse-auth\/; SameSite=Strict; Secure; HttpOnly$/);
assert.match(liCookie, /^s2hdr_li=1; Max-Age=2592000; Path=\/; SameSite=Strict; Secure$/);

// refresh: needs the cookie, rotates it
r = await call('refresh');
assert.equal(r.status, 401);
r = await call('refresh', { cookie: 'other=1; __Secure-s2hdr_rt=RT1' });
j = await r.json();
assert.equal(r.status, 200);
assert.equal(kcCalls.at(-1).params.refresh_token, 'RT1');
assert.ok(!('refresh_token' in j));
assert.match(cookiesOf(r)[0], /^__Secure-s2hdr_rt=RT2;/, 'rotated');
// expired/revoked: cookies cleared
r = await call('refresh', { cookie: '__Secure-s2hdr_rt=bogus' });
assert.equal(r.status, 400);
assert.ok(cookiesOf(r).every((c) => /Max-Age=0/.test(c)), 'cleared on invalid_grant');
// logout: revokes at Keycloak, clears cookies
r = await call('logout', { cookie: '__Secure-s2hdr_rt=RT2' });
assert.equal(r.status, 204);
assert.deepEqual(kcCalls.at(-1), { path: 'openid-connect/logout', params: { client_id: CLIENT, refresh_token: 'RT2' } });
assert.ok(cookiesOf(r).every((c) => /Max-Age=0/.test(c)));
// plain-http dev: no Secure flag or __Secure- prefix (browsers would drop them)
r = await call('token', { base: 'http://localhost:1410', origin: SITE, body: form({ client_id: CLIENT, device_code: 'DC', code_verifier: 'v' }) });
assert.match(cookiesOf(r)[0], /^s2hdr_rt=RT\d+; .*HttpOnly$/);
assert.ok(!/Secure/.test(cookiesOf(r).join()));
console.log('1. worker: guards, refresh token only in an HttpOnly cookie, rotation, clearing, logout: ok');

// ---------------------------------------------------------------- 2. real CDSE
kc = null;
const device = { client_id: CLIENT, scope: 'openid email', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' };
r = await call('device', { body: form(device) });
j = await r.json();
assert.equal(r.status, 200, JSON.stringify(j));
assert.match(j.user_code, /^[A-Z]{4}-[A-Z]{4}$/);
r = await call('token', { body: form({ client_id: CLIENT, device_code: j.device_code, code_verifier: 'x'.repeat(43) }) });
assert.equal((await r.json()).error, 'authorization_pending');
r = await realFetch(`${BASE}/cdse-auth/device`, { method: 'POST', headers: { ...FORM, Origin: BASE }, body: form(device) });
assert.equal(r.status, 200, 'through the server at BASE');
console.log('2. real CDSE device code + pending token, direct and via the server: ok');

// ---------------------------------------------------------------- 3. page with stubbed Keycloak
kc = stubKeycloak;
const browser = await chromium.launch({ executablePath: findChrome() });
const ctx = await browser.newContext();
const csp = [];
await ctx.addInitScript(() => document.addEventListener('securitypolicyviolation',
  (e) => console.log(`CSP-VIOLATION ${e.violatedDirective} ${e.blockedURI} at ${e.sourceFile}:${e.lineNumber}:${e.columnNumber}`)));
// answer /cdse-auth/* in Node with the real Worker code (and the Keycloak stub)
await ctx.route('**/cdse-auth/**', async (route) => {
  const req = route.request();
  const res = await proxy.fetch(new Request(req.url(), { method: req.method(), headers: await req.allHeaders(), body: req.postData() }), env);
  const headers = Object.fromEntries([...res.headers].filter(([k]) => k !== 'set-cookie'));
  if (res.headers.getSetCookie().length) headers['set-cookie'] = res.headers.getSetCookie().join('\n');
  await route.fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) });
});
const page = await ctx.newPage();
page.on('console', (m) => m.text().startsWith('CSP-VIOLATION') && csp.push(m.text()));
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(`${BASE}/`);
const popup = ctx.waitForEvent('page');
await page.click('#login');
(await popup).close();
await page.waitForFunction(() => /Test User/.test(document.getElementById('user').textContent), null, { timeout: 15000 });
assert.equal(await page.textContent('#device-site'), new URL(BASE).host, 'consent text names this site');
const seen = await page.evaluate(() => ({ cookie: document.cookie, storage: JSON.stringify(localStorage) + JSON.stringify(sessionStorage) }));
assert.match(seen.cookie, /s2hdr_li=1/);
assert.ok(!/RT\d/.test(seen.cookie + seen.storage), `refresh token visible to scripts: ${JSON.stringify(seen)}`);
const jar = await ctx.cookies();
assert.ok(jar.find((c) => c.name.endsWith('s2hdr_rt') && c.httpOnly && c.sameSite === 'Strict'), 'HttpOnly cookie in the browser');
console.log('3. page login: user shown, refresh token only in an HttpOnly cookie: ok');

await page.reload();
await page.waitForFunction(() => /Test User/.test(document.getElementById('user').textContent), null, { timeout: 15000 });
assert.equal(kcCalls.at(-1).params.grant_type, 'refresh_token');
console.log('3. reload: session resumed from the cookie: ok');

await page.click('#logout');
await page.waitForFunction(() => !document.getElementById('login').hidden);
await page.waitForFunction(() => !/s2hdr_li/.test(document.cookie));
assert.ok(!(await ctx.cookies()).some((c) => c.name.includes('s2hdr')), 'cookies cleared');
assert.ok(kcCalls.some((c) => c.path === 'openid-connect/logout'));
await page.reload();
await page.waitForTimeout(1500);
assert.equal(await page.textContent('#user'), '', 'still logged out after reload');
console.log('3. logout: cookies cleared, CDSE session ended, stays logged out: ok');
await ctx.close();

// ---------------------------------------------------------------- 4. real login UI
kc = null;
const ctx2 = await browser.newContext();
const page2 = await ctx2.newPage();
page2.on('console', (m) => m.text().startsWith('CSP-VIOLATION') && csp.push(m.text()));
await page2.addInitScript(() => document.addEventListener('securitypolicyviolation',
  (e) => console.log(`CSP-VIOLATION ${e.violatedDirective} ${e.blockedURI} at ${e.sourceFile}:${e.lineNumber}:${e.columnNumber}`)));
await page2.goto(`${BASE}/`);
const tabPromise = ctx2.waitForEvent('page');
await page2.click('#login');
await page2.waitForFunction(() => /^[A-Z]{4}-[A-Z]{4}$/.test(document.getElementById('device-code').textContent));
const code = await page2.textContent('#device-code');
const tab = await tabPromise;
await tab.waitForSelector('input[name=username], input#username', { timeout: 20000 });
console.log(`4. real login: code ${code} shown, CDSE sign-in form open in the new tab: ok`);
await page2.click('#device-cancel');
await page2.waitForFunction(() => document.getElementById('device').hidden && !document.getElementById('login').hidden);
await page2.waitForTimeout(2000); // let map tiles and STAC requests run under the CSP
await browser.close();

const headers = await realFetch(`${BASE}/`).then((res) => res.headers.get('content-security-policy'));
if (headers) {
  assert.deepEqual(csp, [], 'CSP violations');
  console.log('CSP: present, no violations');
} else {
  console.log('CSP: not served here (Vite dev); run against `npm run preview:cf` to check it');
}

// Checks the login proxy (../proxy/worker.js) directly and through the dev server, then the login
// UI up to the point where a human has to approve the code. Needs a dev server (BASE, default http://localhost:1410).
// Usage: node test/auth-proxy-test.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import proxy from '../../proxy/worker.js';

const BASE = process.env.BASE ?? 'http://localhost:1410';
const CLIENT = 'sh-b1c3a958-52d4-40fe-a333-153595d1c71e';
const ORIGIN = 'https://wallpapers.example';
const env = { ALLOWED_ORIGINS: `${ORIGIN},http://localhost:1410` };
const form = (o) => new URLSearchParams(o).toString();
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const device = { client_id: CLIENT, scope: 'openid email', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256' };
const call = (path, { origin = ORIGIN, method = 'POST', body, headers = FORM } = {}) =>
  proxy.fetch(new Request(`https://proxy.example/cdse-auth${path}`, { method, body, headers: { ...headers, ...(origin && { Origin: origin }) } }), env);

// --- worker, called directly
let r = await call('/device', { method: 'OPTIONS', body: undefined });
assert.equal(r.status, 204);
assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
r = await call('/device', { origin: 'https://evil.example', body: form(device) });
assert.equal(r.status, 403, 'unknown origin rejected');
r = await call('/device', { body: form({ ...device, client_id: 'someone-else' }) });
assert.equal(r.status, 400, 'other client ids rejected');
r = await call('/userinfo', { body: form(device) });
assert.equal(r.status, 404, 'only the three routes');
r = await call('/device', { body: JSON.stringify(device), headers: { 'Content-Type': 'application/json' } });
assert.equal(r.status, 415);
r = await call('/device', { body: form(device) });
let j = await r.json();
assert.equal(r.status, 200, JSON.stringify(j));
assert.match(j.user_code, /^[A-Z]{4}-[A-Z]{4}$/);
assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
r = await call('/token', { body: form({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: CLIENT, device_code: j.device_code }) });
j = await r.json();
assert.equal(j.error, 'authorization_pending', JSON.stringify(j));
console.log('worker: ok (preflight, origin/client/route/content-type guards, device code, pending token)');

// --- through the Vite dev server
r = await fetch(`${BASE}/cdse-auth/device`, { method: 'POST', headers: { ...FORM, Origin: BASE }, body: form(device) });
j = await r.json();
assert.equal(r.status, 200, JSON.stringify(j));
assert.ok(j.user_code);
console.log('dev server proxy: ok');

// --- login UI: click, see the code, CDSE tab opened with it
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
const ctx = await browser.newContext();
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(`${BASE}/`);
const tabPromise = ctx.waitForEvent('page');
await page.click('#login');
await page.waitForFunction(() => /^[A-Z]{4}-[A-Z]{4}$/.test(document.getElementById('device-code').textContent));
const code = await page.textContent('#device-code');
const tab = await tabPromise;
await tab.waitForURL(/identity\.dataspace\.copernicus\.eu/);
// Keycloak takes the prefilled code and moves on to its sign-in form
assert.match(tab.url(), /user_code=|login-actions\/authenticate/, tab.url());
await tab.waitForSelector('input[name=username], input#username', { timeout: 15000 });
console.log(`UI: code ${code} shown, CDSE sign-in form open in the new tab`);
await page.click('#device-cancel');
await page.waitForFunction(() => document.getElementById('device').hidden && !document.getElementById('login').hidden);
console.log('UI: cancel restores the login button');
await browser.close();

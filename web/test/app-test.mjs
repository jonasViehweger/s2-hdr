// Headless smoke test of the wallpaper app against the running dev server (npm run dev).
// Injects an access token from the Python client (uv run, refresh token in its store) instead of
// the interactive login. Usage: node test/app-test.mjs [url] [--lock] [--export]
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { findChrome } from './chrome.mjs';

const args = process.argv.slice(2);
const url = args.find((a) => a.startsWith('http')) ?? 'http://localhost:1410/#ll=25.15989,-80.59605&z=11&level=L1C&date=2019-12-12&size=3840x2160';
const shot = (name) => `${process.env.OUT ?? '.'}/${name}.png`;

const token = execFileSync('uv', ['run', '--project', '..', 'python', '-c', `
import openeo
c = openeo.connect('openeosh.dataspace.copernicus.eu').authenticate_oidc_refresh_token()
print(c.auth.bearer.split('/')[-1])`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

const browser = await chromium.launch({ executablePath: findChrome(), headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on('console', (m) => m.type() === 'error' && console.log('console:', m.text()));
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto(url);
await page.waitForFunction(() => window.__useToken);
await page.evaluate((t) => window.__useToken(t), token);

const text = (id) => page.$eval(`#${id}`, (e) => e.textContent);
await page.waitForFunction(() => !/checking|searching/.test(document.getElementById('acq').textContent));
console.log('acq     :', (await text('acq')).replace('\n', ' | '));
console.log('frame   :', await text('footprint'));
console.log('warn    :', await text('warn'));

for (const [key, label] of [['ArrowLeft', 'prev'], ['ArrowRight', 'next'], ['ArrowRight', 'next']]) {
  await page.keyboard.press(key);
  await page.waitForFunction(() => !/checking|searching/.test(document.getElementById('acq').textContent));
  console.log(`${label.padEnd(8)}:`, (await text('acq')).replace('\n', ' | '));
}
await page.waitForTimeout(8000);
console.log('tiles   :', await text('tiles'));
await page.screenshot({ path: shot('app-explore') });

if (args.includes('--lock')) {
  await page.click('#lock');
  await page.waitForFunction(() => !/Fetching/.test(document.getElementById('busy').textContent), null, { timeout: 300e3 });
  console.log('busy    :', await text('busy'));
  console.log('log     :', await text('log'));
  await page.screenshot({ path: shot('app-preview') });
  if (args.includes('--export')) {
    await page.click('#export');
    await page.waitForFunction(() => window.__export || /failed/.test(document.getElementById('busy').textContent), null, { timeout: 600e3 });
    console.log('export  :', await page.evaluate(() => JSON.stringify(window.__export)), await text('busy'));
    console.log('log     :', await text('log'));
  }
}
await browser.close();

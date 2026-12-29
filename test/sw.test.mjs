// The wisp's service worker in a real (full) Chromium: registered by the wrapper with the
// wisp's scope, and a push delivered to it shows a notification at once. The lighter
// headless build denies notifications outright, so this one runs the full browser.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const port = 6200 + Math.floor(Math.random() * 300);
const origin = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'mist-sw-'));
const env = { ...process.env, MIST_STATE: stateDir, MIST_PORT: String(port), MIST_URL: origin };
const mist = (...args) => execFileSync(process.execPath, ['bin/mist.mjs', ...args], { env, encoding: 'utf8' });
let host, browser;
after(async () => {
  await browser?.close();
  if (host && host.exitCode === null) { const s = new Promise((r) => host.once('exit', r)); host.kill(); await s; }
  rmSync(stateDir, { recursive: true, force: true });
});

test('the service worker shows a pushed message', async () => {
  host = spawn(process.execPath, ['bin/mist.mjs', 'serve'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => host.stdout.once('data', r));
  mist('wisp', 'fam');
  browser = await chromium.launch({ channel: 'chromium', args: ['--disable-gpu'] });
  const context = await browser.newContext();
  await context.grantPermissions(['notifications'], { origin });
  const page = await context.newPage();
  await page.goto(mist('invite', 'fam', '--name', 'Bo').trim());
  await page.getByRole('button', { name: 'Join' }).click();
  await page.locator('mist-chrome .dot.connected').waitFor({ state: 'attached' });
  const scope = await page.evaluate(async () => new URL((await navigator.serviceWorker.ready).scope).pathname);
  assert.equal(scope, '/w/fam/');
  const cdp = await context.newCDPSession(page);
  const regs = [];
  cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => regs.push(...e.registrations));
  await cdp.send('ServiceWorker.enable');
  await page.waitForTimeout(500);
  const registrationId = regs.find((r) => r.scopeURL.endsWith('/w/fam/')).registrationId;
  await cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data: JSON.stringify({ title: 'Mama', body: 'Hallo', url: '/w/fam/' }) });
  await page.waitForTimeout(800);
  const shown = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => [n.title, n.body, n.data?.url]));
  assert.deepEqual(shown, [['Mama', 'Hallo', '/w/fam/']]);
  // A second one with the same tag takes the first one's place, but not in silence.
  const tagged = async (more) => {
    await cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data: JSON.stringify({ title: 'T', tag: 'one', ...more }) });
    await page.waitForTimeout(500);
    return page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).filter((n) => n.tag === 'one').map((n) => [n.body, n.renotify]));
  };
  assert.deepEqual(await tagged({ body: 'first' }), [['first', true]]);
  assert.deepEqual(await tagged({ body: 'second' }), [['second', true]]);
  assert.deepEqual(await tagged({ body: 'quiet', renotify: false }), [['quiet', false]]);
});

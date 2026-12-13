// The tab wrapper's care with how a page lives: prerendered pages, cancelled module fetches.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const port = 13000 + Math.floor(Math.random() * 500);
const origin = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'mist-wrapper-'));
let host, browser, token, context, page, mainEp;

const api = async (method, path, body) => {
  const res = await fetch(origin + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const t = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${t}`);
  return res.headers.get('content-type')?.includes('json') ? JSON.parse(t) : t;
};
const until = async (what, fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const endpoints = async () => (await api('GET', '/api/wisps/w')).endpoints;
const events = () => api('GET', '/api/wisps/w/events?since=0');
const push = (ep, name, code) => api('PUT', `/api/wisps/w/${ep}/modules/${name}`, code);

const startHost = async () => {
  host = spawn(process.execPath, ['bin/mist.mjs', 'serve'], { env: { ...process.env, MIST_STATE: stateDir, MIST_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => host.stdout.once('data', r));
};
const stopHost = async () => { if (host && host.exitCode === null) { const s = new Promise((r) => host.once('exit', r)); host.kill(); await s; } };

before(async () => {
  await startHost();
  token = readFileSync(join(stateDir, 'agent-token'), 'utf8').trim();
  await api('POST', '/api/wisps', { id: 'w' });
  browser = await chromium.launch();
  context = await browser.newContext();
  page = await context.newPage();
  const { url } = await api('POST', '/api/wisps/w/invites', { identity: { name: 'Ann' } });
  await page.goto(url);
  await page.getByRole('button', { name: 'Join' }).click();
  await page.waitForURL(`${origin}/w/w/`);
  mainEp = await until('the first tab', async () => (await endpoints()).find((e) => e.connected)?.id);
});

after(async () => {
  await browser?.close();
  await stopHost();
  rmSync(stateDir, { recursive: true, force: true });
});

test('a tab says how it was opened', async () => {
  const ev = (await events()).find((e) => e.type === 'endpoint.connected');
  assert.deepEqual(ev.caps.opened, { type: 'navigate', prerendered: false, discarded: false });
});

// Chromium won't prerender while a test harness is attached ("PrerenderingDisabledByDevTools"),
// so the page is made to look prerendered before the wrapper runs.
test('a prerendered page joins only once it is shown', async () => {
  const pre = await browser.newContext();
  await pre.addCookies(await context.cookies());
  await pre.addInitScript(() => {
    let prerendering = true;
    Object.defineProperty(Document.prototype, 'prerendering', { configurable: true, get: () => prerendering });
    globalThis.showPrerendered = () => { prerendering = false; document.dispatchEvent(new Event('prerenderingchange')); };
  });
  const p = await pre.newPage();
  const before = (await endpoints()).length;
  await p.goto(`${origin}/w/w/`);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await endpoints()).length, before, 'no endpoint while prerendered');
  await p.evaluate(() => globalThis.showPrerendered());
  await until('the shown page joins', async () => (await endpoints()).length === before + 1);
  await pre.close();
});

// The first page's own endpoint: other tabs of the same person come and go.
const tabId = async () => mainEp;

test('Chromium\'s wording for a cancelled module fetch is the one the wrapper knows', async () => {
  const [name, message] = await page.evaluate(async () => {
    const url = URL.createObjectURL(new Blob(['export default 1'], { type: 'text/javascript' }));
    URL.revokeObjectURL(url);
    try { await import(url); return ['none', '']; } catch (err) { return [err.constructor.name, err.message]; }
  });
  assert.equal(name, 'TypeError');
  assert.match(message, /dynamically imported module/);
});

test('a module whose fetch fails once is fetched again, and nobody hears of it', async () => {
  const ep = await tabId();
  await page.evaluate(() => {
    const original = URL.createObjectURL;
    let first = true;
    URL.createObjectURL = (blob) => {
      const url = original(blob);
      if (first) { first = false; URL.revokeObjectURL(url); URL.createObjectURL = original; }
      return url;
    };
  });
  const errorsBefore = (await events()).filter((e) => e.type === 'error').length;
  await push(ep, 'retried', "export default () => { const p = document.body.appendChild(document.createElement('p')); p.id = 'retried'; p.textContent = 'loaded on the second try'; return () => p.remove(); }");
  await page.locator('#retried').waitFor();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await events()).filter((e) => e.type === 'error').length, errorsBefore);
});

test('a running module hears that its tab is connected again; a swapped-out version no longer does', async () => {
  const ep = await tabId();
  await push(ep, 'resync', "export default (ctx) => { globalThis.v1 = 0; ctx.onConnect(() => { globalThis.v1++; }); }");
  await until('v1 mounted', () => page.evaluate(() => globalThis.v1 === 0));
  await stopHost();
  await startHost();
  await until('v1 heard the reconnect once', () => page.evaluate(() => globalThis.v1 === 1), 15000);
  await push(ep, 'resync', "export default (ctx) => { globalThis.v2 = 0; ctx.onConnect(() => { globalThis.v2++; }); }");
  await until('v2 mounted', () => page.evaluate(() => globalThis.v2 === 0));
  await stopHost();
  await startHost();
  await until('v2 heard the reconnect once', () => page.evaluate(() => globalThis.v2 === 1), 15000);
  assert.equal(await page.evaluate(() => globalThis.v1), 1, 'the swapped-out version was released');
  // A version that arrives with the reconnect is installed afresh: it mounts, nothing more.
  const other = await context.newPage();
  await other.goto(`${origin}/w/w/`);
  const ep2 = await until('a second tab', async () => (await endpoints()).find((e) => e.connected && e.id !== ep)?.id);
  const v3 = await push(ep2, 'resync', "export default (ctx) => { globalThis.v3 = (globalThis.v3 ?? 0) + 1; ctx.onConnect(() => { globalThis.v3connect = true; }); }");
  await stopHost();
  const file = join(stateDir, 'wisps', 'w', 'endpoints', `${ep}.json`);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.modules.find((m) => m.name === 'resync').version = v3.version;
  writeFileSync(file, JSON.stringify(saved));
  await startHost();
  await until('v3 installed with the reconnect', () => page.evaluate(() => globalThis.v3 === 1), 15000);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await page.evaluate(() => globalThis.v3connect ?? false), false, 'a module installed on the reconnect only mounts');
  await other.close();
});

test('a module that throws while loading is an import error, tried once', async () => {
  const ep = await tabId();
  await push(ep, 'throws', "globalThis.evaluated = (globalThis.evaluated ?? 0) + 1; throw new TypeError('broken on purpose');");
  const errs = await until('the error', async () => {
    const e = (await events()).filter((x) => x.type === 'error' && x.module === 'throws');
    return e.length && e;
  });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal((await events()).filter((x) => x.type === 'error' && x.module === 'throws').length, 1);
  assert.equal(errs[0].phase, 'import');
  assert.match(errs[0].message, /broken on purpose/);
  assert.equal(await page.evaluate(() => globalThis.evaluated), 1, 'a broken module is not tried again');
});

test('a fetch cancelled while the page is hidden is reported as the page closing', async () => {
  const ep = await tabId();
  await page.evaluate(() => {
    const original = URL.createObjectURL;
    URL.createObjectURL = (blob) => { const url = original(blob); URL.revokeObjectURL(url); return url; };
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  });
  await push(ep, 'closing', 'export default () => {}');
  const err = await until('the error', async () => (await events()).find((x) => x.type === 'error' && x.module === 'closing'));
  assert.equal(err.phase, 'import (page closing)');
});

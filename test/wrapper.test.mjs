// The tab wrapper's care with how a page lives: prerendered pages, cancelled module fetches.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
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
  browser = await chromium.launch({ args: ['--disable-gpu'] });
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

// The viewer's pane is another origin's frame. Here: same site, another port (Lax cookies still go).
test('in a frame, a link to another site opens in its own window; in a plain tab the wrapper leaves it alone', async () => {
  const parent = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<iframe src="${origin}/w/w/" width="800" height="600"></iframe>`); });
  await new Promise((r) => parent.listen(0, '127.0.0.1', r));
  const viewer = await context.newPage();
  try {
    await viewer.goto(`http://127.0.0.1:${parent.address().port}/`);
    const frame = await until('the framed wisp', async () => viewer.frames().find((f) => f.url().startsWith(`${origin}/w/w/`)));
    await until('the framed wrapper', () => frame.evaluate(() => Boolean(document.querySelector('mist-chrome'))));
    const probe = async (target) => target.evaluate(() => {
      globalThis.opened = [];
      window.open = (...args) => { globalThis.opened.push(args); return null; };
      const a = document.body.appendChild(document.createElement('a'));
      a.id = 'out';
      a.href = 'https://example.org/somewhere';
      a.textContent = 'a link elsewhere';
      a.style.cssText = 'display:block;position:fixed;top:0;left:0;padding:20px;background:#fff;z-index:2147483646';
      globalThis.prevented = null;
      // Registered after the wrapper's: sees whether it acted, then keeps the page here.
      document.addEventListener('click', (ev) => { globalThis.prevented = ev.defaultPrevented; ev.preventDefault(); });
    });
    await probe(frame);
    await frame.click('#out');
    const framed = await frame.evaluate(() => ({ opened: globalThis.opened, prevented: globalThis.prevented, at: location.pathname }));
    assert.deepEqual(framed.opened, [['https://example.org/somewhere', '_blank', 'noopener,noreferrer']]);
    assert.equal(framed.prevented, true);
    assert.equal(framed.at, '/w/w/');
    // Which links leave the page: other sites and apps; not its own pages, nor what it made.
    const asks = await frame.evaluate((links) => links.map((href) => {
      globalThis.opened = [];
      document.getElementById('out').setAttribute('href', href);
      document.getElementById('out').click();
      return [href, globalThis.opened[0]?.[0] ?? null, globalThis.prevented];
    }), ['someapp://notes/node/user:a-1', 'mailto:a@example.org', '/w/w/', '#part', 'blob:null/1', 'data:text/plain,x', 'javascript:void 0']);
    assert.deepEqual(asks, [
      ['someapp://notes/node/user:a-1', 'someapp://notes/node/user:a-1', true], ['mailto:a@example.org', 'mailto:a@example.org', true],
      ['/w/w/', null, false], ['#part', null, false], ['blob:null/1', null, false], ['data:text/plain,x', null, false], ['javascript:void 0', null, false]]);
    await probe(page);
    await page.click('#out');
    const plain = await page.evaluate(() => ({ opened: globalThis.opened, prevented: globalThis.prevented }));
    assert.deepEqual(plain.opened, [], 'a plain tab opens nothing');
    assert.equal(plain.prevented, false, 'and leaves the click to the page');
    const app = await page.evaluate(() => { document.getElementById('out').href = 'someapp://x'; document.getElementById('out').click(); return [globalThis.opened, globalThis.prevented]; });
    assert.deepEqual(app, [[], false], 'an app link too');
    await page.evaluate(() => document.getElementById('out').remove());
  } finally {
    await viewer.close();
    parent.close();
  }
});


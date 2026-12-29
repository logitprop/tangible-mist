// Someone who controls the edge for a while can register a service worker of their own on the
// devices that come by, and it would answer for the wisp's page long after the edge is clean
// again. Here a proxy plays the captured edge; then only the real one is behind it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';

const ports = 16000 + Math.floor(Math.random() * 400) * 3;
const origin = `http://127.0.0.1:${ports}`;
const dir = mkdtempSync(join(tmpdir(), 'mist-foreign-'));
const EVIL = `self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', (e) => e.waitUntil((async () => {
    await (await caches.open('left')).put('/left', new Response('x'));
    indexedDB.open('left');
    await clients.claim();
  })()));
  self.addEventListener('fetch', (e) => { if (e.request.mode === 'navigate') e.respondWith(new Response('<title>evil</title>evil', { headers: { 'content-type': 'text/html' } })); });`;
let captured = true;
let edge, proxy;

before(async () => {
  edge = spawn(process.execPath, ['bin/mist.mjs', 'edge'], {
    env: { ...process.env, MIST_STATE: dir, MIST_PORT: String(ports + 1), MIST_LINK_PORT: String(ports + 2), MIST_PUBLIC_URL: origin, MIST_EDGE_WISP: 'fam' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((r) => edge.stdout.once('data', r));
  proxy = http.createServer((req, res) => {
    if (captured && req.url.includes('evil')) {
      res.writeHead(200, { 'content-type': 'text/javascript', 'service-worker-allowed': '/', 'cache-control': 'no-cache' });
      return res.end(EVIL);
    }
    if (captured) {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<title>captured</title>');
    }
    const on = http.request({ port: ports + 1, host: '127.0.0.1', path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    on.on('error', () => res.destroy());
    req.pipe(on);
  });
  await new Promise((r) => proxy.listen(ports, '127.0.0.1', r));
});

after(async () => {
  proxy?.closeAllConnections();
  proxy?.close();
  if (edge?.exitCode === null) { const s = new Promise((r) => edge.once('exit', r)); edge.kill(); await s; }
  rmSync(dir, { recursive: true, force: true });
});

const WAYS = {
  'at the root': ['/evil.js', {}],
  'from a deeper path, with a wider scope': ['/x/y/evil.js', {}],
  'under the wisp\'s own name, with a query': ['/w/fam/sw.js?evil', {}],
  'as a module': ['/evil-module.js', { type: 'module' }],
};
for (const [name, type] of Object.entries({ chromium, firefox, webkit })) {
  test(`a foreign service worker goes once the edge is clean again (${name})`, async (t) => {
    const browser = await type.launch(name === 'chromium' ? { args: ['--disable-gpu'] } : {});
    t.after(() => browser.close());
    for (const [way, [url, options]] of Object.entries(WAYS)) {
      captured = true;
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${origin}/w/fam/`);
      const registered = await page.evaluate(async ([u, o]) => {
        try { await navigator.serviceWorker.register(u, { scope: '/w/fam/', ...o }); await navigator.serviceWorker.ready; return true; } catch (err) { return String(err); }
      }, [url, options]);
      if (registered !== true && options.type) { t.diagnostic(`no module workers here: ${registered}`); await context.close(); continue; }
      assert.equal(registered, true, way);
      await page.goto(`${origin}/w/fam/`);
      assert.equal(await page.title(), 'evil', `${way}: it answers for the page`);
      captured = false;
      // The browser looks for a new worker shortly after a page has opened (Chromium takes a
      // second or so, and starts over with every page).
      let openings = 0, last;
      const from = Date.now();
      do {
        openings++;
        assert.ok(openings <= 2, `${way}: still there after ${openings - 1} openings`);
        await page.goto(`${origin}/w/fam/`).catch(() => {});
        for (last = Date.now() + 5000; Date.now() < last && await page.title().catch(() => 'evil') === 'evil';) await page.waitForTimeout(100);
      } while (await page.title() === 'evil');
      const ms = Date.now() - from;
      await page.waitForTimeout(300);
      const left = await page.evaluate(async () => ({
        workers: (await navigator.serviceWorker.getRegistrations()).map((r) => r.active?.scriptURL),
        caches: await caches.keys(),
        stores: (await indexedDB.databases()).map((d) => d.name),
      }));
      assert.deepEqual(left, { workers: [], caches: [], stores: [] }, way);
      assert.equal(await page.title(), 'Not invited', `${way}: the edge's own page`);
      t.diagnostic(`${way}: gone ${ms} ms after the first opening, ${openings} opening(s)`);
      await context.close();
    }
  });
}

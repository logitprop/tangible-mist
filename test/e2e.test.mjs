// End to end, in a real browser: a host in a child process, an agent talking to /api.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const port = 5300 + Math.floor(Math.random() * 500);
const origin = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'mist-e2e-'));
const sink = join(stateDir, 'agent-inbox.txt');
let host, browser, token;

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
const push = (target, name, code) => api('PUT', `/api/wisps/demo/${target}/modules/${name}`, code);
const events = (since = 0) => api('GET', `/api/wisps/demo/events?since=${since}`);
const until = async (what, fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const event = (pred, what, ms) => until(what, async () => (await events()).find(pred), ms);

async function startHost() {
  host = spawn(process.execPath, ['bin/mist.mjs', 'serve'], {
    env: { ...process.env, MIST_STATE: stateDir, MIST_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve) => host.stdout.once('data', resolve));
}

before(async () => {
  await startHost();
  token = readFileSync(join(stateDir, 'agent-token'), 'utf8').trim();
  await api('POST', '/api/wisps', { id: 'demo', notify: `cat >> '${sink}'; echo >> '${sink}'` });
  browser = await chromium.launch({ args: ['--disable-gpu'] });
});

after(async () => {
  await browser?.close();
  if (host && host.exitCode === null) {
    const stopped = new Promise((resolve) => host.once('exit', resolve));
    host.kill();
    await stopped;
  }
  if (process.env.MIST_E2E_KEEP) console.log(`kept ${stateDir}`);
  else rmSync(stateDir, { recursive: true, force: true });
});

async function join_(name) {
  const { url } = await api('POST', '/api/wisps/demo/invites', { identity: { name } });
  const page = await browser.newPage();
  await page.goto(url);
  await page.goto(url);
  await page.getByRole('button', { name: 'Join' }).click();
  await page.waitForURL(`${origin}/w/demo/`);
  return { page, url };
}

const STORE = readFileSync(new URL('../examples/endpoint-store.mjs', import.meta.url), 'utf8');
const COUNTER = (label) => `
export default function mount(ctx) {
  const { store } = globalThis;
  store.state.count ??= 0;
  const b = ctx.handoff ?? document.body.appendChild(document.createElement('button'));
  b.id = 'counter';
  const render = () => { b.textContent = '${label} ' + store.state.count; };
  ctx.listen(b, 'click', () => { store.state.count++; ctx.send({ clicked: store.state.count }); });
  ctx.cleanup(store.watch(render));
  render();
  return (why) => (why === 'swap' ? b : b.remove());
}`;
const count = async (ep) => (await api('POST', `/api/wisps/demo/${ep}/eval`, 'return store.raw().count')).value;

test('the loop: join, push, swap, message, errors, reload, hangs', async (t) => {
  const { page, url } = await join_('Guest');

  await t.test('a GET does not burn the invite; the click does', async () => {
    const res = await fetch(url);
    assert.equal(res.status, 410);
  });

  await t.test('a used invite leads a joined browser to its wisp; only local pages may frame it', async () => {
    const [c] = await page.context().cookies();
    const res = await fetch(url, { headers: { cookie: `mist=${c.value}` }, redirect: 'manual' });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/w/demo/');
    const shell = await fetch(`${origin}/w/demo/`, { headers: { cookie: `mist=${c.value}` } });
    assert.equal(shell.status, 200);
    assert.equal(shell.headers.get('content-security-policy'), "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*");
    assert.match(c.sameSite, /Lax/, 'over plain HTTP the cookie stays SameSite=Lax');
  });

  let ep;
  await t.test('a new endpoint starts empty and wakes the agent', async () => {
    await page.getByText('empty endpoint').waitFor();
    const e = await event((e) => e.type === 'endpoint.new', 'endpoint.new');
    assert.deepEqual(e.identity, { name: 'Guest' });
    ep = e.endpoint;
    await until('notify delivery', () => existsSync(sink) && readFileSync(sink, 'utf8').includes('endpoint.new'));
  });

  await t.test('push installs modules; messages go through the backbone; the agent reads state by eval', async () => {
    await push('backbone', 'relay', `export default (ctx) => { ctx.onMessage((d, from) => ctx.notify('click', { d, from: from.endpoint })); }`);
    await push(ep, 'store', STORE);
    await push(ep, 'counter', COUNTER('Count'));
    await page.locator('#counter').click();
    await page.locator('#counter').click();
    assert.equal(await page.locator('#counter').textContent(), 'Count 2');
    assert.equal(await count(ep), 2);
    await event((e) => e.type === 'notify' && e.data?.d?.clicked === 2, 'backbone notify');
  });

  await t.test('the host keeps no copy of a tab\'s state', async () => {
    const res = await fetch(`${origin}/api/wisps/demo/${ep}/state`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 404);
    const record = readFileSync(join(stateDir, 'wisps', 'demo', 'endpoints', `${ep}.json`), 'utf8');
    assert.doesNotMatch(record, /"count"/);
  });

  await t.test('hot-swap keeps state that lives outside the swapped module', async () => {
    await push(ep, 'counter', COUNTER('Clicks:'));
    await until('new label', async () => (await page.locator('#counter').textContent()) === 'Clicks: 2');
  });

  await t.test('a module keeps its DOM in place across a swap and hands over live values', async () => {
    await push(ep, 'kept', `export default (ctx) => {
      const el = document.createElement('p'); el.id = 'kept'; el.textContent = 'v1'; document.body.append(el);
      const live = { hello: () => 'from v1' };
      return (why) => (why === 'swap' ? { el, live } : el.remove());
    }`);
    await page.locator('#kept').waitFor();
    await push(ep, 'kept', `export default (ctx) => {
      const { el, live } = ctx.handoff;
      el.textContent = 'v2 got ' + live.hello() + ' after v' + ctx.module.previous;
      return (why) => (why === 'swap' ? { el, live } : el.remove());
    }`);
    await until('handoff', async () => (await page.locator('#kept').textContent().catch(() => '')) === 'v2 got from v1 after v1');
    assert.equal(await page.locator('#kept').count(), 1);
    await api('DELETE', `/api/wisps/demo/${ep}/modules/kept`);
    await until('removed', async () => (await page.locator('#kept').count()) === 0);
  });

  await t.test('backbone modules hand off too', async () => {
    const code = `export default (ctx) => {
      const n = (ctx.handoff?.n ?? 0) + 1;
      globalThis.handed = { n, previous: ctx.module.previous };
      return () => ({ n });
    }`;
    await push('backbone', 'tally', code);
    await push('backbone', 'tally', code);
    await until('backbone handoff', async () => {
      const r = await api('POST', '/api/wisps/demo/backbone/eval', 'return globalThis.handed');
      return r.value?.n === 2 && r.value.previous === 1;
    });
    await api('DELETE', '/api/wisps/demo/backbone/modules/tally');
  });

  await t.test('a failing mount is reported with its module and noted in the wrapper\'s corner', async () => {
    await push(ep, 'broken', `export default () => { null.boom; }`);
    await page.getByText('broken@1 failed').waitFor();
    const e = await event((e) => e.type === 'error' && e.module === 'broken', 'error event');
    assert.equal(e.phase, 'mount');
    assert.equal(e.version, 1);
    assert.match(e.stack, /mist:broken@1/);
    assert.equal(await page.locator('#counter').textContent(), 'Clicks: 2');
  });

  await t.test('an error storm is one event plus one count', async () => {
    await push(ep, 'storm', `export default (ctx) => { const t = setInterval(() => { throw new Error('tick'); }, 10); ctx.cleanup(() => clearInterval(t)); setTimeout(() => clearInterval(t), 600); }`);
    const summary = await event((e) => e.type === 'error' && e.module === 'storm' && e.repeated, 'storm summary', 6000);
    const all = (await events()).filter((e) => e.type === 'error' && e.module === 'storm');
    assert.equal(all.length, 2);
    assert.equal(all[0].group, all[1].group);
    assert.ok(summary.repeated > 5, `repeated ${summary.repeated}`);
    await api('DELETE', `/api/wisps/demo/${ep}/modules/storm`);
  });

  await t.test('reload: the host rebuilds the code, the store module restores its state', async () => {
    await page.reload();
    await until('rebuilt', async () => (await page.locator('#counter').textContent().catch(() => '')) === 'Clicks: 2');
    const o = await api('GET', '/api/wisps/demo');
    assert.equal(o.endpoints.length, 1);
    assert.equal(o.endpoints[0].id, ep);
  });

  await t.test('the agent can write state and read the page by eval', async () => {
    await api('POST', `/api/wisps/demo/${ep}/eval`, 'store.state.count = 40');
    await until('state set', async () => (await page.locator('#counter').textContent()) === 'Clicks: 40');
    const r = await api('POST', `/api/wisps/demo/${ep}/eval`, `return document.querySelector('#counter').textContent`);
    assert.deepEqual(r, { ok: true, value: 'Clicks: 40' });
  });

  await t.test('backbone code can install code on new endpoints without waking the agent first', async () => {
    await push('backbone', 'greeter', `export default (ctx) => { ctx.onJoin((e) => { if (e.isNew) ctx.push(e.id, 'hello', "export default (c) => { const p = document.createElement('p'); p.textContent = 'hi ' + c.endpoint.identity.name; document.body.append(p); }"); }); }`);
    const { page: p2 } = await join_('Second');
    await p2.getByText('hi Second').waitFor();
    const second = await event((e) => e.type === 'endpoint.connected' && e.new && e.identity?.name === 'Second', 'second connected');
    assert.ok(!(await events()).some((e) => e.type === 'endpoint.new' && e.endpoint === second.endpoint),
      'a join the backbone handles does not reach the agent');
    await p2.close();
  });

  await t.test('an offline endpoint can be forgotten, a connected one cannot', async () => {
    const gone = await until('the closed tab to be offline', async () => (await api('GET', '/api/wisps/demo')).endpoints.find((e) => e.identity?.name === 'Second' && !e.connected));
    await api('DELETE', `/api/wisps/demo/${gone.id}`);
    assert.ok(!(await api('GET', '/api/wisps/demo')).endpoints.some((e) => e.id === gone.id));
    await assert.rejects(api('DELETE', `/api/wisps/demo/${ep}`), /409/);
  });

  await t.test('a hidden tab is not reported for slow heartbeats', async () => {
    const { page: hidden } = await join_('Hidden');
    const id = (await event((e) => e.type === 'endpoint.connected' && e.new && e.identity?.name === 'Hidden', 'hidden joined')).endpoint;
    await hidden.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await new Promise((r) => setTimeout(r, 300));
    hidden.evaluate(() => { while (true); }).catch(() => {});
    await new Promise((r) => setTimeout(r, 10000));
    assert.ok(!(await events()).some((e) => e.type === 'endpoint.unresponsive' && e.endpoint === id));
    await hidden.close({ runBeforeUnload: false });
  });

  await t.test('a quiet tab that answers no ping is asleep, not stuck; a frozen tab is left alone', async () => {
    // Stands in for a suspended phone: connects, then neither heartbeats nor answers pings.
    const [c] = await page.context().cookies();
    const sleeper = new WebSocket(`ws://127.0.0.1:${port}/w/demo/ws`, { headers: { cookie: `mist=${c.value}`, origin }, autoPong: false });
    let sleeperId = null;
    sleeper.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'welcome') sleeperId = m.endpoint; });
    sleeper.on('open', () => sleeper.send(JSON.stringify({ t: 'hello', endpoint: null, caps: {} })));
    const { page: frozen } = await join_('Frozen');
    const frozenId = (await event((e) => e.type === 'endpoint.connected' && e.new && e.identity?.name === 'Frozen', 'frozen joined')).endpoint;
    const cdp = await frozen.context().newCDPSession(frozen);
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
    const asleep = await event((e) => e.type === 'endpoint.asleep' && e.endpoint === sleeperId, 'asleep', 20000);
    assert.equal(asleep.wake, false);
    const all = await events();
    assert.ok(!all.some((e) => e.type === 'endpoint.unresponsive' && [sleeperId, frozenId].includes(e.endpoint)));
    sleeper.close();
    await cdp.send('Page.setWebLifecycleState', { state: 'active' });
    await frozen.close();
  });

  await t.test('a socket from another origin is refused even with the cookie', async () => {
    const [c] = await page.context().cookies();
    const code = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/w/demo/ws`, { headers: { cookie: `mist=${c.value}`, origin: 'https://evil.example' } });
      ws.on('unexpected-response', (_, res) => resolve(res.statusCode));
      ws.on('open', () => resolve('open'));
    });
    assert.equal(code, 403);
  });

  await t.test('each wisp installs as its own app', async () => {
    const m = await (await fetch(`${origin}/w/demo/manifest.webmanifest`)).json();
    assert.deepEqual([m.id, m.scope, m.start_url], ['/w/demo/', '/w/demo/', '/w/demo/']);
    assert.equal((await fetch(`${origin}/w/demo/icon.svg`)).headers.get('content-type'), 'image/svg+xml');
    await api('PATCH', '/api/wisps/demo', { app: { name: 'Demo app', color: '#123456' } });
    assert.equal((await (await fetch(`${origin}/w/demo/manifest.webmanifest`)).json()).name, 'Demo app');
    const cdp = await page.context().newCDPSession(page);
    const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
    // Playwright's contexts are private windows; that is the test's doing, not the page's.
    assert.deepEqual(installabilityErrors.map((e) => e.errorId).filter((id) => id !== 'in-incognito'), []);
  });

  await t.test('a host restart: tabs reconnect and keep their code and state', async () => {
    const stopped = new Promise((resolve) => host.once('exit', resolve));
    host.kill('SIGTERM');
    await stopped;
    await page.locator('mist-chrome .dot.disconnected').waitFor({ state: 'attached' });
    await startHost();
    await page.locator('mist-chrome .dot.connected').waitFor({ state: 'attached', timeout: 15000 });
    assert.equal(await page.locator('#counter').textContent(), 'Clicks: 40');
    const o = await api('GET', '/api/wisps/demo');
    assert.equal(o.endpoints.find((e) => e.id === ep).connected, true);
    await page.locator('#counter').click();
    await until('state after restart', async () => (await count(ep)) === 41);
  });

  await t.test('deleting a wisp disconnects its tabs for good', async () => {
    await api('POST', '/api/wisps', { id: 'gone' });
    const { url } = await api('POST', '/api/wisps/gone/invites', {});
    const p3 = await browser.newPage();
    await p3.goto(url);
    await p3.getByRole('button', { name: 'Join' }).click();
    await p3.locator('mist-chrome .dot.connected').waitFor({ state: 'attached' });
    await api('DELETE', '/api/wisps/gone');
    await p3.locator('mist-chrome .dot.disconnected').waitFor({ state: 'attached' });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(await p3.locator('mist-chrome .dot.disconnected').count(), 1);
    assert.equal((await fetch(`${origin}/w/gone/`)).status, 404);
    await p3.close();
  });

  await t.test('a hung backbone is reported, and restarting it brings it back', async () => {
    const hang = api('POST', '/api/wisps/demo/backbone/eval', 'while (true) {}');
    await event((e) => e.type === 'backbone.unresponsive', 'backbone.unresponsive', 9000);
    assert.equal((await hang).ok, false);
    await api('POST', '/api/wisps/demo/backbone/restart');
    const r = await api('POST', '/api/wisps/demo/backbone/eval', 'return [...ctx.modules.keys()]');
    assert.deepEqual(r.value, ['relay', 'greeter']);
  });

  await t.test('a hung endpoint is reported', async () => {
    api('POST', `/api/wisps/demo/${ep}/eval`, 'while (true) {}').catch(() => {});
    await event((e) => e.type === 'endpoint.unresponsive' && e.endpoint === ep, 'endpoint.unresponsive', 12000);
  });

  await t.test('the agent was woken in batches, not once per event', async () => {
    const batches = readFileSync(sink, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const wakeEvents = (await events()).filter((e) => e.wake).length;
    assert.ok(batches.length < wakeEvents, `${batches.length} batches for ${wakeEvents} waking events`);
    assert.ok(batches.every((b) => Array.isArray(b) && b.every((e) => typeof e.group === 'string')));
    const delivered = batches.flat().map((e) => e.id);
    assert.deepEqual(delivered, [...new Set(delivered)], 'no event delivered twice');
  });
});

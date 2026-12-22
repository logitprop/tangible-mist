// A quiet backbone: noted soon, an alarm only if it stays quiet.
// A quiet tab: stuck if visible and answering pings, asleep if hidden (Safari holds back a
// hidden window's code but still answers pings) or if it answers nothing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const port = 14000 + Math.floor(Math.random() * 500);
const origin = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'mist-quiet-'));
let host, token;
const api = async (method, path, body) => {
  const res = await fetch(origin + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
  return res.json();
};
const events = () => api('GET', '/api/wisps/q/events?since=0');
const until = async (what, fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

before(async () => {
  host = spawn(process.execPath, ['bin/mist.mjs', 'serve'], {
    env: { ...process.env, MIST_STATE: stateDir, MIST_PORT: String(port), MIST_QUIET_VISIBLE_MS: '1500', MIST_QUIET_HIDDEN_MS: '1500', MIST_QUIET_BACKBONE_MS: '2500', MIST_STUCK_BACKBONE_MS: '6000' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((r) => host.stdout.once('data', r));
  token = readFileSync(join(stateDir, 'agent-token'), 'utf8').trim();
  await api('POST', '/api/wisps', { id: 'q' });
});

after(async () => {
  if (host && host.exitCode === null) { const s = new Promise((r) => host.once('exit', r)); host.kill(); await s; }
  rmSync(stateDir, { recursive: true, force: true });
});

// A tab that says hello and then nothing; the ws library answers pings by itself, as a
// browser's network layer does.
async function quietTab(name, hidden, opts = {}) {
  const { url } = await api('POST', '/api/wisps/q/invites', { identity: { name } });
  const res = await fetch(url, { method: 'POST', redirect: 'manual' });
  const cookie = /mist=([^;]+)/.exec(res.headers.get('set-cookie'))[0];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/w/q/ws`, { headers: { cookie, origin }, ...opts });
  const welcome = new Promise((r) => ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'welcome') r(m.endpoint); }));
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ t: 'hello', endpoint: null, caps: {}, hidden }));
  return { ws, id: await welcome };
}

test('a hidden tab whose code is held back is asleep, not stuck, and wakes nobody', async () => {
  const { ws, id } = await quietTab('Geo', true);
  const asleep = await until('endpoint.asleep', async () => (await events()).find((e) => e.type === 'endpoint.asleep' && e.endpoint === id));
  assert.equal(asleep.wake, false);
  assert.match(asleep.detail, /answers pings/);
  assert.equal((await events()).some((e) => e.type === 'endpoint.unresponsive' && e.endpoint === id), false);
  ws.send(JSON.stringify({ t: 'hb' }));
  await until('endpoint.awake', async () => (await events()).some((e) => e.type === 'endpoint.awake' && e.endpoint === id));
  ws.close();
});

test('a visible tab that answers pings but sends nothing is stuck, and wakes the agent', async () => {
  const { ws, id } = await quietTab('Vi', false);
  const stuck = await until('endpoint.unresponsive', async () => (await events()).find((e) => e.type === 'endpoint.unresponsive' && e.endpoint === id));
  assert.equal(stuck.wake, true);
  ws.close();
});

test('a tab heard from between the ping and its answer is not stuck', async () => {
  const { ws, id } = await quietTab('Lu', false, { autoPong: false });
  const pinged = new Promise((r) => ws.once('ping', r));
  await pinged;
  ws.send(JSON.stringify({ t: 'hb' }));
  ws.pong();
  await new Promise((r) => setTimeout(r, 700));
  assert.equal((await events()).some((e) => e.endpoint === id && /unresponsive|asleep/.test(e.type)), false);
  ws.close();
});

const stalls = async () => (await events()).filter((e) => e.type.startsWith('backbone.')).map((e) => [e.type, e.wake]);
const spin = (ms) => fetch(`${origin}/api/wisps/q/backbone/eval`, {
  method: 'POST', headers: { authorization: `Bearer ${token}` }, body: `const end = Date.now() + ${ms}; while (Date.now() < end) {} return 1`,
}).then((r) => r.text());

test('a backbone that stalls for a moment is noted and wakes nobody', async () => {
  await spin(4800);
  await until('backbone.responsive', async () => (await stalls()).length === 2);
  assert.deepEqual(await stalls(), [['backbone.unresponsive', false], ['backbone.responsive', false]]);
});

test('one that stays silent wakes the agent, once', async () => {
  await spin(10000);
  await until('backbone.responsive', async () => (await stalls()).length === 5);
  assert.deepEqual((await stalls()).slice(2), [['backbone.unresponsive', false], ['backbone.unresponsive', true], ['backbone.responsive', false]]);
});

test('time in which the host itself was held up is not held against the backbone', async () => {
  const before = (await stalls()).length;
  host.kill('SIGSTOP');
  await new Promise((r) => setTimeout(r, 8000));
  host.kill('SIGCONT');
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual((await stalls()).slice(before), []);
});

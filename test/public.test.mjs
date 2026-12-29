// The public profile: what a host on the open internet does differently.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const port = 15300 + Math.floor(Math.random() * 200); // (fetch refuses some lower ports)
const apiPort = port + 300;
const origin = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'mist-public-'));
const env = { ...process.env, MIST_STATE: stateDir, MIST_PORT: String(port), MIST_API_PORT: String(apiPort), MIST_PUBLIC_URL: origin, MIST_PROFILE: 'public', MIST_RATE: '20,40' };
delete env.MIST_URL;
const mist = (...args) => execFileSync(process.execPath, ['bin/mist.mjs', ...args], { env, encoding: 'utf8' });
let host;
const start = async () => {
  host = spawn(process.execPath, ['bin/mist.mjs', 'serve'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => host.stdout.once('data', r));
};
const stop = async () => { if (host && host.exitCode === null) { const s = new Promise((r) => host.once('exit', r)); host.kill(); await s; } };
after(async () => { await stop(); rmSync(stateDir, { recursive: true, force: true }); });

const join_ = async (name) => {
  const invite = mist('invite', 'fam', '--name', name).trim();
  const res = await fetch(invite, { method: 'POST', redirect: 'manual' });
  return { setCookie: res.headers.get('set-cookie'), cookie: /mist=([^;]+)/.exec(res.headers.get('set-cookie'))[0] };
};
const socket = (cookie, wsOrigin = origin, host) => new WebSocket(`ws://127.0.0.1:${port}/w/fam/ws`, { headers: { cookie, origin: wsOrigin, ...(host ? { host } : {}) } });
const opened = (ws) => new Promise((resolve) => { ws.on('open', () => resolve('open')); ws.on('unexpected-response', (_, r) => resolve(r.statusCode)); });

test('public profile', async (t) => {
  await start();
  mist('wisp', 'fam');

  await t.test('the agent API is only on its loopback port', async () => {
    assert.equal((await fetch(`${origin}/api/wisps`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${apiPort}/api/wisps`)).status, 401);
    assert.match(mist('wisps'), /"id": "fam"/);
  });

  await t.test('a stranger learns nothing about which wisps exist', async () => {
    for (const path of ['/w/%s/', '/w/%s/join/abc', '/w/%s/manifest.webmanifest', '/w/%s/icon.svg']) {
      const a = await fetch(origin + path.replace('%s', 'fam'));
      const b = await fetch(origin + path.replace('%s', 'nosuch'));
      assert.equal(a.status, b.status, path);
      assert.equal(await a.text(), await b.text(), path);
    }
    assert.equal((await fetch(`${origin}/w/fam/sw.js`)).status, 200);
    assert.equal((await fetch(`${origin}/w/nosuch/sw.js`)).status, 200);
  });

  const { setCookie, cookie } = await join_('Alice');

  await t.test('the cookie is Lax, not partitioned, and lasts 90 days', () => {
    assert.match(setCookie, /SameSite=Lax/);
    assert.doesNotMatch(setCookie, /Partitioned|SameSite=None/);
    assert.match(setCookie, /Max-Age=7776000/);
  });

  await t.test('the wisp page carries the policy; every response nosniff; manifest behind the session', async () => {
    const res = await fetch(`${origin}/w/fam/`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy');
    for (const d of ["default-src 'self'", "script-src 'self' blob: 'unsafe-eval'", "connect-src 'self'", "object-src 'none'", "worker-src 'self' blob:", "manifest-src 'self'", "frame-ancestors 'none'", "base-uri 'none'"]) assert.ok(csp.includes(d), d);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(await res.text(), /crossorigin="use-credentials"/);
    assert.equal(res.headers.get('set-cookie'), setCookie, 'a device in use stays signed in');
    assert.equal((await fetch(`${origin}/w/fam/manifest.webmanifest`, { headers: { cookie } })).status, 200);
  });

  await t.test('the socket needs this host\'s exact origin; a forged Host header does not help', async () => {
    assert.equal(await opened(socket(cookie, 'http://evil.example', 'evil.example')), 403);
    const ws = socket(cookie);
    assert.equal(await opened(ws), 'open');
    ws.close();
  });

  await t.test('a flood of messages closes the connection', async () => {
    const ws = socket(cookie);
    await opened(ws);
    const closed = new Promise((r) => ws.on('close', (code) => r(code)));
    for (let i = 0; i < 100; i++) ws.send(JSON.stringify({ t: 'hb' }));
    assert.equal(await closed, 1008);
    assert.match(mist('events', 'fam', '--since', '0'), /endpoint\.throttled/);
  });

  await t.test('a revoked device is out, its tabs told to stop', async () => {
    const ws = socket(cookie);
    await opened(ws);
    ws.send(JSON.stringify({ t: 'hello', endpoint: null, caps: {} }));
    const id = await new Promise((r) => ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'welcome') r(m.endpoint); }));
    const closed = new Promise((r) => ws.on('close', (code) => r(code)));
    assert.equal(JSON.parse(mist('sessions', 'fam')).length, 1);
    mist('revoke', 'fam', id);
    assert.equal(await closed, 4403);
    assert.equal((await fetch(`${origin}/w/fam/`, { headers: { cookie } })).status, 403);
  });

  await t.test('a failed redemption is logged', async () => {
    await fetch(`${origin}/w/fam/join/not-a-real-token`, { method: 'POST', redirect: 'manual' });
    assert.match(mist('events', 'fam', '--since', '0'), /invite\.failed/);
  });

  await t.test('mist pull: the waking events since the last pull, for a harness that polls', async () => {
    const pull = () => { try { return { code: 0, out: mist('pull', 'fam') }; } catch (err) { return { code: err.status, out: err.stdout }; } };
    assert.equal(pull().code, 1, 'the first pull only sets its cursor');
    const { cookie: c } = await join_('Dana');
    const ws = socket(c);
    await opened(ws);
    ws.send(JSON.stringify({ t: 'hello', endpoint: null, caps: {} }));
    await new Promise((r) => ws.on('message', (d) => JSON.parse(String(d)).t === 'welcome' && r()));
    ws.send(JSON.stringify({ t: 'msg', module: 'chat', data: { say: 'hallo' } }));
    await new Promise((r) => setTimeout(r, 400));
    const second = pull();
    assert.equal(second.code, 0);
    assert.match(second.out, /message from \w+ \{"name":"Dana"\} chat: \{"say":"hallo"\}/);
    assert.equal(pull().code, 1, 'nothing new');
    ws.close();
  });

  await t.test('a session unused for its lifetime no longer opens the wisp; an old one in use does', async () => {
    const [{ cookie: unused }, { cookie: inUse }] = [await join_('Carol'), await join_('Dora')];
    for (const c of [unused, inUse]) assert.equal((await fetch(`${origin}/w/fam/`, { headers: { cookie: c } })).status, 200);
    await stop();
    const file = join(stateDir, 'wisps', 'fam', 'sessions.json');
    const sessions = JSON.parse(readFileSync(file, 'utf8'));
    const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
    for (const s of Object.values(sessions)) Object.assign(s, { created: ago(300), used: ago(s.identity.name === 'Carol' ? 91 : 89) });
    writeFileSync(file, JSON.stringify(sessions));
    await start();
    assert.equal((await fetch(`${origin}/w/fam/`, { headers: { cookie: unused } })).status, 403);
    assert.equal((await fetch(`${origin}/w/fam/`, { headers: { cookie: inUse } })).status, 200);
  });
});

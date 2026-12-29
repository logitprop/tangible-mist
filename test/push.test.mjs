// Web Push end to end against a fake push service: subscribe from a tab, push from the
// backbone, decrypt what arrives with the tab's own keys, check the VAPID signature.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { createECDH, createDecipheriv, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const port = 15600 + Math.floor(Math.random() * 300);
const origin = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'mist-push-'));
const env = { ...process.env, MIST_STATE: stateDir, MIST_PORT: String(port), MIST_URL: origin, MIST_PUBLIC_URL: origin, MIST_PUSH_HOSTS: '127.0.0.1' };
const mist = (...args) => execFileSync(process.execPath, ['bin/mist.mjs', ...args], { env, encoding: 'utf8' });
// The fake push service lives in this process, so anything that waits on it must not block.
const mistAsync = async (...args) => (await promisify(execFile)(process.execPath, ['bin/mist.mjs', ...args], { env, encoding: 'utf8' })).stdout;
let host;
let service;
const received = [];
let answer = 201;

before(async () => {
  service = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(answer); res.end(); });
  });
  await new Promise((r) => service.listen(0, '127.0.0.1', r));
  host = spawn(process.execPath, ['bin/mist.mjs', 'serve'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => host.stdout.once('data', r));
  mist('wisp', 'fam');
});

after(async () => {
  service?.close();
  if (host && host.exitCode === null) { const s = new Promise((r) => host.once('exit', r)); host.kill(); await s; }
  rmSync(stateDir, { recursive: true, force: true });
});

async function joinAs(name) {
  const invite = mist('invite', 'fam', '--name', name).trim();
  const res = await fetch(invite, { method: 'POST', redirect: 'manual' });
  const cookie = /mist=([^;]+)/.exec(res.headers.get('set-cookie'))[0];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/w/fam/ws`, { headers: { cookie, origin } });
  const welcome = await new Promise((resolve) => {
    ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'welcome') resolve(m); });
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', endpoint: null, caps: {} })));
  });
  return { ws, welcome };
}

function browserKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { ecdh, auth: randomBytes(16) };
}

// RFC 8291, the receiving side.
function decrypt(body, { ecdh, auth }) {
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const sealed = body.subarray(21 + idlen);
  const uaPublic = ecdh.getPublicKey();
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(asPublic), auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2, 'padding delimiter of the last record');
  return JSON.parse(plain.subarray(0, -1));
}

test('push: subscribe, send from the backbone, decrypt, verify', async (t) => {
  const { ws, welcome } = await joinAs('Bo');
  const keys = browserKeys();
  const serviceUrl = `http://127.0.0.1:${service.address().port}`;

  await t.test('the welcome carries the host\'s public push key', () => {
    assert.match(welcome.push?.key ?? '', /^[A-Za-z0-9_-]{87}$/);
  });

  ws.send(JSON.stringify({ t: 'push.subscribe', subscription: { endpoint: `${serviceUrl}/push/bo`, keys: { p256dh: keys.ecdh.getPublicKey().toString('base64url'), auth: keys.auth.toString('base64url') } } }));
  ws.send(JSON.stringify({ t: 'push.subscribe', subscription: { endpoint: 'https://evil.example/collect', keys: { p256dh: 'x', auth: 'y' } } }));
  await new Promise((r) => setTimeout(r, 300));

  await t.test('a push from the backbone arrives, encrypted for that browser only', async () => {
    const result = JSON.parse(await mistAsync('eval', 'fam', 'backbone', 'return await ctx.pushTo("Bo", { title: "Mama", body: "Kommst du am Sonntag?", url: "/w/fam/" })'));
    assert.deepEqual(result, { sent: 1, gone: 0, failed: [] });
    const r = received.at(-1);
    assert.equal(r.url, '/push/bo');
    assert.equal(r.headers['content-encoding'], 'aes128gcm');
    assert.equal(r.headers.ttl, '86400');
    assert.deepEqual(decrypt(r.body, keys), { title: 'Mama', body: 'Kommst du am Sonntag?', url: '/w/fam/' });
  });

  await t.test('the VAPID token is signed with the host\'s key, for the push service\'s origin', () => {
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(received.at(-1).headers.authorization);
    assert.equal(k, welcome.push.key);
    const [head, claims, sig] = token.split('.');
    const c = JSON.parse(Buffer.from(claims, 'base64url'));
    assert.equal(c.aud, serviceUrl);
    assert.equal(c.sub, origin);
    const pub = Buffer.from(k, 'base64url');
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
    assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  });

  await t.test('only known push services are accepted as endpoints', () => {
    const subs = JSON.parse(readFileSync(join(stateDir, 'wisps', 'fam', 'push.json'), 'utf8'));
    assert.deepEqual(subs.map((s) => new URL(s.endpoint).host), [new URL(serviceUrl).host]);
    assert.match(mist('events', 'fam', '--since', '0'), /push\.refused .*evil\.example/);
  });

  await t.test('a subscription the push service no longer knows is dropped', async () => {
    answer = 410;
    const result = JSON.parse(await mistAsync('eval', 'fam', 'backbone', 'return await ctx.pushTo("*", { title: "x" })'));
    assert.deepEqual(result, { sent: 0, gone: 1, failed: [] });
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'wisps', 'fam', 'push.json'), 'utf8')), []);
    answer = 201;
  });

  ws.close();
});

// What members say survives everything between them and the backbone: a link that breaks, an
// edge or a core that is killed, a backbone that is not there. Each message must reach the
// backbone, and count there once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, writeSync, appendFileSync, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { seal, unseal, sealKeyFrom } from '../src/shared/seal.mjs';
import { HeldInbox } from '../src/host/held.mjs';
import { HeldQueue } from '../src/edge/held.mjs';

const ports = 11000 + Math.floor(Math.random() * 400) * 4;
const core = { port: ports, dir: mkdtempSync(join(tmpdir(), 'mist-hcore-')) };
const edge = { port: ports + 1, link: ports + 2, dir: mkdtempSync(join(tmpdir(), 'mist-hedge-')) };
const proxy = { port: ports + 3, cutAfter: Infinity, seen: 0, socks: new Set(), server: null };
const edgeUrl = `http://127.0.0.1:${edge.port}`;
const coreEnv = { ...process.env, MIST_STATE: core.dir, MIST_PORT: String(core.port), MIST_URL: `http://127.0.0.1:${core.port}`, MIST_HANDLER_MS: '1500' };
const run = promisify(execFile);
const mist = async (...args) => (await run(process.execPath, ['bin/mist.mjs', ...args], { env: coreEnv, encoding: 'utf8' })).stdout;
const until = async (what, fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 60));
  }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const logs = [];
const launch = async (args, env) => {
  const p = spawn(process.execPath, ['bin/mist.mjs', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => logs.push(String(d)));
  p.stderr.on('data', (d) => logs.push(String(d)));
  await new Promise((r) => p.stdout.once('data', r));
  return p;
};
const end = async (p, signal = 'SIGTERM') => { if (p && p.exitCode === null && p.signalCode === null) { const s = new Promise((r) => p.once('exit', r)); p.kill(signal); await s; } };
let coreProc, edgeProc, coreKey, cookie, session;
const startCore = async () => { coreProc = await launch(['serve'], coreEnv); };
const startEdge = async (extra = {}) => {
  edgeProc = await launch(['edge'], { ...process.env, MIST_STATE: edge.dir, MIST_PORT: String(edge.port), MIST_LINK_PORT: String(edge.link), MIST_PUBLIC_URL: edgeUrl, MIST_EDGE_WISP: 'fam', MIST_CORE_KEY: coreKey, MIST_RATE: '2000,4000', ...extra });
};
const events = async () => JSON.parse(await mist('events', 'fam', '--since', '0', '--json'));
const linked = () => until('the link', async () => JSON.parse(await mist('wisps')).find((x) => x.id === 'fam').edge?.connected);
const queueFile = join(edge.dir, 'queue.jsonl');
const queue = () => (existsSync(queueFile) ? readFileSync(queueFile, 'utf8').split('\n').filter(Boolean) : []);

// Like the real ones: keeps what it got in a file, and drops a message id it has seen.
const CHAT = `
  import { appendFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
  import { join } from 'node:path';
  export default function mount(ctx) {
    const file = join(ctx.dir, 'got.jsonl'), all = join(ctx.dir, 'given.jsonl');
    const seen = new Set(existsSync(file) ? readFileSync(file, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l).cid) : []);
    ctx.onMessage((data, from) => {
      appendFileSync(all, JSON.stringify({ cid: data.cid, id: from.id }) + '\\n');
      if (data.spin) { while (true) {} }
      if (seen.has(data.cid)) return;
      seen.add(data.cid);
      appendFileSync(file, JSON.stringify({ cid: data.cid, id: from.id, who: from.identity?.name, late: from.queuedAt != null }) + '\\n');
      const die = join(ctx.dir, 'die-after-' + data.cid);
      if (existsSync(die)) { rmSync(die); process.kill(process.pid, 'SIGKILL'); }
      if (data.never) return new Promise(() => {});
      if (data.bad) throw new Error('on purpose');
    });
  }`;
const data = (name) => join(core.dir, 'wisps', 'fam', 'data', name);
const got = () => (existsSync(data('got.jsonl')) ? readFileSync(data('got.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const given = () => readFileSync(data('given.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const pushChat = async (code = CHAT, name = 'chat') => { const f = join(core.dir, `${name}.mjs`); writeFileSync(f, code); await mist('push', 'fam', 'backbone', name, f); };

async function tab() {
  const ws = new WebSocket(`ws://127.0.0.1:${edge.port}/w/fam/ws`, { headers: { cookie, origin: edgeUrl } });
  ws.on('error', () => {});
  await new Promise((r, j) => { ws.on('open', r); ws.on('unexpected-response', (_, x) => j(new Error(`HTTP ${x.statusCode}`))); });
  ws.send(JSON.stringify({ t: 'hello', endpoint: null, caps: {} }));
  await new Promise((r) => ws.once('message', r));
  return { ws, say: (cid, more = {}) => ws.send(JSON.stringify({ t: 'msg', module: 'chat', data: { cid, ...more } })) };
}
let round = 0;
const names = (n) => { round++; return Array.from({ length: n }, (_, i) => `r${round}-${String(i).padStart(3, '0')}`); };
const arrived = (cids) => until(`${cids.length} messages`, () => { const have = new Set(got().map((g) => g.cid)); return cids.every((c) => have.has(c)); });
const once = (cids) => assert.deepEqual(got().map((g) => g.cid).filter((c) => cids.includes(c)), cids, 'every message, once, in order');

before(async () => {
  proxy.server = net.createServer((a) => {
    const b = net.connect(edge.link, '127.0.0.1');
    for (const s of [a, b]) { proxy.socks.add(s); s.on('error', () => {}); s.on('close', () => { proxy.socks.delete(s); a.destroy(); b.destroy(); }); }
    a.pipe(b);
    b.on('data', (d) => {
      proxy.seen += d.length;
      if (proxy.seen > proxy.cutAfter) {
        // Half of a chunk arrives, then nothing more.
        proxy.cutAfter = Infinity;
        b.pause();
        b.removeAllListeners('data');
        a.write(d.subarray(0, d.length >> 1), () => { a.destroy(); b.destroy(); });
        return;
      }
      a.write(d);
    });
  });
  await new Promise((r) => proxy.server.listen(proxy.port, '127.0.0.1', r));
  await startCore();
  coreKey = (await mist('core-key')).trim();
  const edgeKey = (await run(process.execPath, ['bin/mist.mjs', 'edge-key'], { env: { ...process.env, MIST_STATE: edge.dir }, encoding: 'utf8' })).stdout.trim();
  await startEdge();
  await mist('wisp', 'fam');
  await pushChat();
  await mist('link', 'fam', `ws://127.0.0.1:${proxy.port}/link`, '--key', edgeKey, '--public-url', edgeUrl);
  await linked();
  const res = await fetch((await mist('invite', 'fam', '--name', 'Ann')).trim(), { method: 'POST', redirect: 'manual' });
  cookie = /mist=([^;]+)/.exec(res.headers.get('set-cookie'))[0];
  session = Object.keys(JSON.parse(readFileSync(join(edge.dir, 'sessions.json'), 'utf8')))[0];
});
after(async () => {
  await end(coreProc);
  await end(edgeProc);
  proxy.server.close();
  for (const s of proxy.socks) s.destroy();
  for (const d of [core.dir, edge.dir]) rmSync(d, { recursive: true, force: true });
});

test('with everything there: each message arrives once, and the edge keeps nothing', async () => {
  const t = await tab();
  const cids = names(30);
  for (const c of cids) t.say(c);
  await arrived(cids);
  once(cids);
  assert.ok(got().every((g) => g.who === 'Ann' && /^[\w-]{22}:\d+$/.test(g.id)));
  assert.ok(got().every((g) => !g.late), 'none of them had to wait');
  await until('an empty queue', () => queue().length === 0);
  t.ws.close();
});

test('while the core is away the edge\'s disk holds only sealed text', async () => {
  await end(coreProc);
  const t = await tab();
  t.say('secret-cid', { text: 'something private' });
  await until('the entry', () => queue().length === 1);
  const disk = readFileSync(queueFile, 'utf8');
  assert.ok(!/private|secret-cid|Ann|chat/.test(disk), disk);
  assert.deepEqual(Object.keys(JSON.parse(queue()[0])).sort(), ['at', 'k', 'n', 'q', 's', 't', 'tab']);
  t.ws.close();
  await startCore();
  await arrived(['secret-cid']);
  assert.equal(got().find((g) => g.cid === 'secret-cid').who, 'Ann', 'the tab is long gone; the message is still hers');
});

test('the link breaks in the middle of handing over, twice: nothing missing, nothing double', async () => {
  await end(coreProc);
  const t = await tab();
  const cids = names(400);
  for (const c of cids) t.say(c, { text: 'x'.repeat(300) });
  await until('all of them on disk', () => queue().length === 400);
  proxy.seen = 0;
  proxy.cutAfter = 60_000;
  await startCore();
  await until('the first cut', () => proxy.cutAfter === Infinity);
  proxy.cutAfter = proxy.seen + 90_000;
  await until('the second cut', () => proxy.cutAfter === Infinity);
  await arrived(cids);
  once(cids);
  await until('an empty queue', () => queue().length === 0);
  assert.equal((await events()).filter((e) => e.type === 'queue.gap').length, 0);
  t.ws.close();
});

test('a link that dies without a word: what was sent into it is sent again', async () => {
  const t = await tab();
  const [a, b] = names(2);
  t.say(a);
  await arrived([a]);
  // From now on nothing gets through, and neither side is told.
  for (const s of proxy.socks) s.pause();
  for (const s of proxy.socks) s.unpipe?.();
  const stuck = [...proxy.socks];
  t.say(b);
  await wait(300);
  assert.ok(!got().some((g) => g.cid === b));
  assert.equal(queue().length, 1, 'the edge still has it');
  for (const s of stuck) s.destroy();
  await arrived([b]);
  once([a, b]);
  t.ws.close();
});

test('the edge is killed in the middle: it goes on where it was', async () => {
  await end(coreProc);
  const t = await tab();
  const cids = names(300);
  for (const c of cids) t.say(c, { text: 'y'.repeat(200) });
  await until('all of them on disk', () => queue().length === 300);
  proxy.seen = 0;
  proxy.cutAfter = 50_000;
  await startCore();
  await until('part of them', () => proxy.cutAfter === Infinity);
  await end(edgeProc, 'SIGKILL');
  await startEdge();
  await arrived(cids);
  once(cids);
  await until('an empty queue', () => queue().length === 0);
});

test('the core is killed after the backbone took a message and before it was noted', async () => {
  const cids = names(20);
  writeFileSync(data(`die-after-${cids[7]}`), '');
  const t = await tab();
  const gone = new Promise((r) => coreProc.once('exit', (code, signal) => r(signal)));
  for (const c of cids) t.say(c);
  assert.equal(await gone, 'SIGKILL');
  await startCore();
  await arrived(cids);
  once(cids);
  const twice = given().filter((g) => g.cid === cids[7]);
  assert.ok(twice.length >= 2 && new Set(twice.map((g) => g.id)).size === 1, 'it came twice, with the same id');
  await until('an empty queue', () => queue().length === 0);
  t.ws.close();
});

test('a backbone that does not come up takes nothing: the messages wait on the edge, and the agent hears of it', async () => {
  await pushChat("export default () => { throw new Error('data file damaged, not touched'); }");
  const t = await tab();
  const cids = names(3);
  for (const c of cids) t.say(c);
  await until('the wake', async () => (await events()).some((e) => e.type === 'queue.waiting' && e.wake && /mist ls/.test(e.detail)));
  // Also after a restart of everything, with the module still broken.
  await end(coreProc);
  await startCore();
  await linked();
  await wait(600);
  assert.equal(queue().length, 3);
  assert.ok(!(await events()).some((e) => e.type === 'message' && cids.includes(e.data?.cid)), 'and they are not in the event log either');
  await pushChat();
  await arrived(cids);
  once(cids);
  t.ws.close();
});

test('a broken module that is taken away: what waited arrives, without another message', async () => {
  const t = await tab();
  await pushChat("throw new Error('on purpose')", 'extra');
  await until('it is broken', async () => JSON.parse(await mist('wisps')).find((x) => x.id === 'fam').backbone.modules.find((m) => m.name === 'extra').status?.ok === false);
  const cids = names(3);
  cids.forEach((c) => t.say(c));
  await wait(400);
  assert.ok(!got().some((g) => cids.includes(g.cid)), 'they wait');
  await mist('rm', 'fam', 'backbone', 'extra');
  await arrived(cids);
  once(cids);
  t.ws.close();
});

test('the only module, broken, is taken away and pushed anew: what waited goes to the new one, also over a restart', async () => {
  const t = await tab();
  await pushChat("export default () => { throw new Error('on purpose'); }");
  await until('it is broken', async () => JSON.parse(await mist('wisps')).find((x) => x.id === 'fam').backbone.modules.find((m) => m.name === 'chat').status?.ok === false);
  const cids = names(3);
  t.say(cids[0]);
  await wait(400);
  await mist('rm', 'fam', 'backbone', 'chat');
  t.say(cids[1]);
  await wait(400);
  await end(coreProc);
  await startCore();
  await linked();
  t.say(cids[2]);
  await wait(600);
  assert.equal(queue().length, 3, 'they wait on the edge');
  await pushChat();
  await arrived(cids);
  once(cids);
  assert.ok(!(await events()).some((e) => e.type === 'message.undelivered' && e.id > 0 && cids.some((c) => JSON.stringify(e).includes(c))));
  assert.ok(!existsSync(join(core.dir, 'wisps/fam/undelivered')) || !readdirSync(join(core.dir, 'wisps/fam/undelivered')).some((f) => cids.some((c) => readFileSync(join(core.dir, 'wisps/fam/undelivered', f), 'utf8').includes(c))), 'and in no file');
  t.ws.close();
});

test('what arrives while the backbone\'s modules are still loading waits for them', async () => {
  await pushChat(`await new Promise((r) => setTimeout(r, 1500));\n${CHAT}`);
  await end(coreProc);
  const t = await tab();
  const cids = names(3);
  for (const c of cids) t.say(c);
  await until('all of them on disk', () => queue().length === 3);
  await startCore();
  await linked();
  await wait(300);
  assert.ok(!got().some((g) => cids.includes(g.cid)), 'the module is not up yet');
  await arrived(cids);
  once(cids);
  assert.ok(!(await events()).some((e) => e.type === 'message' && cids.includes(e.data?.cid)));
  await pushChat();
  t.ws.close();
});

test('a new version that does not even load leaves the old one running, and messages go on', async () => {
  await pushChat('this is not a module', 'chat');
  await until('the error', async () => (await events()).some((e) => e.type === 'error' && e.phase === 'import'));
  const t = await tab();
  const cids = names(2);
  for (const c of cids) t.say(c);
  await arrived(cids);
  await pushChat();
  t.ws.close();
});

test('a handler that never ends its promise, or throws, does not hold up the others', async () => {
  const cids = names(4);
  const t = await tab();
  t.say(cids[0], { never: true });
  t.say(cids[1], { bad: true });
  t.say(cids[2]);
  t.say(cids[3]);
  await arrived(cids);
  await until('an empty queue', () => queue().length === 0);
  assert.ok((await events()).some((e) => e.type === 'queue.slow' && e.wake));
  assert.ok((await events()).some((e) => e.type === 'error' && /on purpose/.test(e.message)));
  t.ws.close();
});

test('a message that hangs the backbone is given three times, then put aside whole', async () => {
  const [poison, next] = names(2);
  const t = await tab();
  t.say(poison, { spin: true });
  t.say(next);
  for (let i = 1; i <= 3; i++) {
    await until(`try ${i}`, () => given().filter((g) => g.cid === poison).length === i);
    assert.equal(queue().length, 2, 'both wait');
    await mist('restart', 'fam', 'backbone');
  }
  await arrived([next]);
  assert.equal(given().filter((g) => g.cid === poison).length, 3);
  const e = (await events()).find((x) => x.type === 'message.undelivered' && /3 times/.test(x.detail));
  assert.ok(e.wake && e.identity.name === 'Ann' && !JSON.stringify(e).includes(poison), 'the log and the wake have no text');
  assert.equal(JSON.parse(readFileSync(e.file, 'utf8')).data.cid, poison, 'the message is whole in a file');
  assert.equal(statSync(e.file).mode & 0o777, 0o600);
  await until('an empty queue', () => queue().length === 0);
  t.ws.close();
});

test('entries taken from the edge\'s disk are missed, in the middle and at the end; damage is told without the text', async () => {
  await end(coreProc);
  const t = await tab();
  const cids = names(6);
  for (const c of cids) t.say(c);
  await until('all of them on disk', () => queue().length === 6);
  t.ws.close();
  await end(edgeProc);
  const lines = queue();
  writeFileSync(queueFile, [lines[0], lines[3], lines[4], '{"t":"held","p":"TOP SECRET', '{"t":"held","q":5,"n":"x","p":"TOP SECRET"}'].join('\n') + '\n');
  await startEdge();
  await startCore();
  await arrived([cids[0], cids[3], cids[4]]);
  const told = await until('the reports', async () => { const e = (await events()).filter((x) => /^queue\.(gap|damaged)$/.test(x.type)); return e.length >= 3 && e.map((x) => x.detail); });
  assert.ok(told.some((d) => /entries \d+ to \d+ .* are missing/.test(d)), told.join('\n'));
  assert.ok(told.some((d) => /should end with entry/.test(d)), told.join('\n'));
  assert.ok(told.some((d) => /2 entries .* could not be read/.test(d)), told.join('\n'));
  assert.ok(!logs.join('').includes('TOP SECRET') && !JSON.stringify(await events()).includes('TOP SECRET'));
});

test('a queue left by the first version is handed over, and what lay open is reported', async () => {
  await end(coreProc);
  await end(edgeProc);
  rmSync(join(edge.dir, 'seal-key.json'));
  const frame = (cid) => JSON.stringify({ t: 'frame', tab: 'oldtab', raw: JSON.stringify({ t: 'msg', module: 'chat', data: { cid } }), at: Date.now() - 60000 });
  appendFileSync(queueFile, [JSON.stringify({ t: 'open', tab: 'oldtab', session, identity: { name: 'Ann' }, hello: { t: 'hello', endpoint: null } }), frame('old-1'), frame('old-2'), JSON.stringify({ t: 'close', tab: 'oldtab' })].join('\n') + '\n');
  await startEdge();
  await startCore();
  await arrived(['old-1', 'old-2']);
  once(['old-1', 'old-2']);
  assert.ok(got().find((g) => g.cid === 'old-1').late);
  const e = await until('the report', async () => (await events()).find((x) => x.type === 'queue.unsealed'));
  assert.ok(e.wake && /^2 entries/.test(e.detail), e.detail);
  assert.ok(existsSync(join(edge.dir, 'seal-key.json')), 'from now on it has the key');
});

// ---- the pieces

const pair = () => { const { publicKey, privateKey } = generateKeyPairSync('x25519'); return { privateKey, publicKey: publicKey.export({ format: 'jwk' }).x }; };

test('a sealed entry opens only with the key, in its place, unaltered', () => {
  const k = pair();
  const head = { wisp: 'fam', q: 'q'.repeat(22), n: 7, k: 'frame', tab: 'abc', at: 1000 };
  const s = seal(sealKeyFrom(k.publicKey), head, 'text ü');
  assert.equal(unseal(k, head, s), 'text ü');
  assert.notEqual(seal(sealKeyFrom(k.publicKey), head, 'text ü'), s, 'a fresh key each time');
  for (const other of [{ wisp: 'other' }, { q: 'r'.repeat(22) }, { n: 8 }, { k: 'log' }, { tab: 'abd' }, { tab: null }, { at: 1001 }]) assert.equal(unseal(k, { ...head, ...other }, s), null, JSON.stringify(other));
  assert.equal(unseal(pair(), head, s), null, 'another key');
  const b = Buffer.from(s, 'base64url');
  for (const i of [0, 1, 20, 33, b.length - 1]) { const c = Buffer.from(b); c[i] ^= 1; assert.equal(unseal(k, head, c.toString('base64url')), null, `byte ${i}`); }
  for (const junk of ['', 'AA', 'x'.repeat(500), null, undefined, 5, {}]) assert.equal(unseal(k, head, junk), null);
  // Points that force the shared secret to zero.
  for (const point of ['00'.repeat(32), `01${'00'.repeat(31)}`, 'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f']) {
    const low = Buffer.from(point, 'hex').toString('base64url');
    assert.throws(() => seal(sealKeyFrom(low), head, 'x'));
    assert.equal(unseal(k, head, Buffer.concat([Buffer.from([1]), Buffer.from(point, 'hex'), Buffer.alloc(40)]).toString('base64url')), null);
  }
});

const inboxFor = (k, over = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'mist-inbox-'));
  const out = { logs: [], confirmed: [], given: [], dir };
  const wisp = {
    id: 'fam', dir, worker: {}, untrusted: {}, link: { edgeLog() {} },
    log: (type, d, o) => out.logs.push([type, d.detail, o?.wake ?? true]), sessionFromEdge: async (m) => String(m.hash),
    heldFrom: () => ({ ep: { id: 'e1', identity: { name: 'Ann' } } }), fromEndpoint: (ep, m) => { if (m.t === 'module.status') throw new Error('must not get here'); },
    toBackbone: (m) => { out.given.push(m); return true; }, ...over,
  };
  out.inbox = new HeldInbox(wisp, { key: () => k, confirm: (q, n) => out.confirmed.push([q, n]) });
  out.wisp = wisp;
  return out;
};
const Q = 'Q'.repeat(22);
const plain = (n, payload, q = Q) => ({ t: 'held', q, n, k: 'frame', at: 1, p: typeof payload === 'string' ? payload : JSON.stringify(payload) });
const msg = (n, q) => plain(n, { session: 'a'.repeat(64), raw: JSON.stringify({ t: 'msg', data: n }) }, q);

test('whatever a captured edge sends, the core stands, and keeps little of it', async () => {
  const o = inboxFor(pair());
  for (const junk of [{}, { q: 5 }, { ...msg(1), q: 'short' }, { ...msg(1), n: -1 }, { ...msg(1), n: 1.5 }, { ...msg(1), n: Number.MAX_SAFE_INTEGER + 1 }, { ...msg(1), k: 'eval' }, { ...msg(1), at: 'x' }, { ...msg(1), tab: '../x' }, { ...msg(1), p: undefined }, { ...msg(1), p: 5 }]) assert.equal(o.inbox.receive(junk), true);
  assert.deepEqual([o.given.length, o.confirmed.length], [0, 0]);
  let n = 0;
  for (const p of ['null', '5', '[]', '"x"', 'not json', '{}', '{"raw":5}', '{"raw":"null"}', '{"raw":"[]"}', JSON.stringify({ raw: '{"t":"module.status"}' }), JSON.stringify({ raw: '{"t":"__proto__"}' })]) assert.equal(o.inbox.receive(plain(++n, p)), true);
  for (const k of ['log', 'session.new']) for (const p of ['null', '5', '{}']) o.inbox.receive({ ...plain(++n, p), k });
  assert.deepEqual(o.confirmed.at(-1), [Q, n], 'nonsense is confirmed, so it does not come back');
  o.inbox.receive({ ...plain(++n, 'x'), p: undefined, s: 'AAAA' });
  for (let i = 0; i < 50; i++) o.inbox.receive(msg(1, String(i).padStart(22, 'z')));
  for (const m of o.given) o.inbox.took(m);
  assert.ok(o.inbox.state.queues.length <= 8);
  const flood = inboxFor(pair());
  let took = 0;
  assert.equal(flood.inbox.receive(msg(5)), false, 'entries 1 to 4 are missing: first a new link');
  assert.equal(flood.inbox.receive(msg(6)), true);
  assert.equal(flood.given.length, 0, 'and until then nothing that would jump the gap');
  flood.inbox.linkGone();
  while (flood.inbox.receive(msg(took + 1)) && took < 5000) took++;
  assert.equal(took, 1000, 'then the link is cut');
  await wait(600);
  assert.ok(o.logs.filter((l) => l[0] === 'queue.unreadable').length === 1, 'told once, not once per entry');
  rmSync(o.dir, { recursive: true });
  rmSync(flood.dir, { recursive: true });
});

test('confirmed is only what the backbone took, up to the first it has not', () => {
  const o = inboxFor(pair());
  for (let n = 1; n <= 5; n++) o.inbox.receive(msg(n));
  const [a, b, c, d, e] = o.given;
  o.inbox.took(b);
  o.inbox.took(c);
  assert.deepEqual(o.confirmed, []);
  o.inbox.took(a);
  assert.deepEqual(o.confirmed, [[Q, 3]]);
  // The link breaks and comes back: 4 is still with the backbone, 5 as well.
  o.inbox.linkGone();
  o.inbox.receive(msg(4));
  o.inbox.receive(msg(5));
  assert.equal(o.given.length, 5, 'not given again while the backbone has them');
  o.inbox.took(d);
  o.inbox.backboneGone();
  o.inbox.backboneUp();
  assert.deepEqual(o.given.slice(5).map((m) => m.data), [5], 'only what it had not finished is given to a new backbone');
  o.inbox.took({ ack: e.ack });
  assert.deepEqual(o.confirmed.at(-1), [Q, 5]);
  const before = o.confirmed.length;
  o.inbox.receive(msg(5));
  assert.deepEqual([o.confirmed.length, o.confirmed.at(-1), o.given.length], [before + 1, [Q, 5], 6], 'one whose confirmation got lost is confirmed again, not given again');
  rmSync(o.dir, { recursive: true });
});

test('a link that breaks while an earlier message is still being handled: the later one is not given again', () => {
  const o = inboxFor(pair());
  for (let n = 1; n <= 2; n++) o.inbox.receive(msg(n));
  o.inbox.took(o.given[1]);
  o.inbox.linkGone();
  for (let n = 1; n <= 2; n++) o.inbox.receive(msg(n));
  assert.deepEqual(o.given.map((m) => m.data), [1, 2]);
  o.inbox.took(o.given[0]);
  assert.deepEqual(o.confirmed.at(-1), [Q, 2]);
  rmSync(o.dir, { recursive: true });
});

test('a file that is not there, or holds half a line, takes nothing else with it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mist-q-'));
  const file = join(dir, 'queue.jsonl');
  const cfg = { wisp: 'fam', queueBytes: 20000, queueEntries: 50 };
  const k = pair();
  const a = new HeldQueue(dir, cfg);
  const sent = [];
  a.linkReady((l) => sent.push(JSON.parse(l)), k.publicKey);
  a.add('frame', { raw: '1' }, { tab: 't' });
  rmSync(file);
  a.confirm(sent[0].q, 1);
  assert.equal(a.entries.length, 0, 'confirmed without a file');
  // A power cut in the middle of a line.
  a.linkGone();
  for (const raw of ['2', '3']) a.add('frame', { raw }, { tab: 't' });
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, text.slice(0, -20));
  const b = new HeldQueue(dir, cfg);
  b.add('frame', { raw: '4' }, { tab: 't' });
  const raws = (q) => { const l = []; q.linkReady((x) => l.push(JSON.parse(x)), k.publicKey); q.linkGone(); return l.filter((e) => e.k === 'frame').map((e) => JSON.parse(unseal(k, { ...e, wisp: 'fam' }, e.s)).raw); };
  assert.deepEqual(raws(b), ['2', '4']);
  assert.deepEqual(raws(new HeldQueue(dir, cfg)), ['2', '4'], 'and after another start');
  assert.equal(readFileSync(file, 'utf8').split('\n').filter(Boolean).every((l) => { try { return JSON.parse(l).t === 'held'; } catch { return false; } }), true, 'the damage is told once and then gone');
  // A disk that takes only part of a line.
  const c = new HeldQueue(dir, cfg);
  const before = readFileSync(file, 'utf8');
  c.write = (fd, line) => writeSync(fd, line.subarray(0, 30));
  assert.equal(c.add('frame', { raw: '5' }, { tab: 't' }), false);
  assert.equal(readFileSync(file, 'utf8'), before, 'nothing half-written stays');
  rmSync(dir, { recursive: true });
});

test('a full disk at the core: nothing is confirmed that could not be noted or kept', async () => {
  let full = true;
  const trouble = [];
  const o = inboxFor(pair(), { trouble: (err) => trouble.push(err.code), undelivered: () => !full });
  mkdirSync(join(o.dir, 'held.json.tmp'));
  o.inbox.receive(msg(1));
  o.inbox.took(o.given[0]);
  assert.deepEqual([o.confirmed, trouble.length > 0], [[], true]);
  rmSync(join(o.dir, 'held.json.tmp'), { recursive: true });
  o.inbox.receive(msg(2));
  o.inbox.took(o.given[1]);
  assert.deepEqual(o.confirmed, [[Q, 1], [Q, 2]], 'as soon as there is room again');
  // One the backbone never finishes with, and no room to put it aside: it stays on the edge.
  o.inbox.receive(msg(3));
  for (let i = 0; i < 3; i++) { o.inbox.backboneGone(); o.inbox.backboneUp(); }
  assert.deepEqual([o.given.length, o.confirmed.at(-1), o.logs.at(-1)[0]], [5, [Q, 2], 'queue.waiting']);
  // The same for one that no handler took and that could not be kept.
  const p = inboxFor(pair());
  p.inbox.receive(msg(1));
  p.inbox.notKept(p.given[0].ack);
  p.inbox.took(p.given[0]);
  assert.deepEqual(p.confirmed, []);
  full = false;
  o.inbox.backboneGone();
  o.inbox.backboneUp();
  assert.deepEqual(o.confirmed.at(-1), [Q, 3]);
  for (const d of [o.dir, p.dir]) rmSync(d, { recursive: true });
});

test('an event log that cannot be written does not take the host down', async () => {
  const log = join(core.dir, 'wisps', 'fam', 'events.jsonl');
  renameSync(log, `${log}.aside`);
  mkdirSync(log);
  const t = await tab();
  const cids = names(3);
  for (const c of cids) t.say(c);
  await arrived(cids);
  await wait(400);
  assert.equal(coreProc.exitCode, null);
  assert.ok(logs.join('').includes('could not write to the disk: EISDIR'));
  rmSync(log, { recursive: true });
  renameSync(`${log}.aside`, log);
  t.ws.close();
});

test('the edge\'s queue is bounded, and says what did not fit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mist-q-'));
  const q = new HeldQueue(dir, { wisp: 'fam', queueBytes: 2000, queueEntries: 5 });
  const results = Array.from({ length: 8 }, (_, i) => q.add('frame', { raw: String(i) }, { tab: 't' }));
  assert.deepEqual(results, [true, true, true, true, true, false, false, false]);
  const again = new HeldQueue(dir, { wisp: 'fam', queueBytes: 2000, queueEntries: 50 });
  const sent = [];
  again.linkReady((l) => sent.push(JSON.parse(l)), pair().publicKey);
  assert.equal(sent.length, 6);
  assert.ok(sent[5].s && sent[5].k === 'log', 'the note about the three that did not fit, sealed by now');
  rmSync(dir, { recursive: true });
});

test('a disk that takes nothing more: the edge lives, sends what it can, and says what it could not keep', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mist-q-'));
  mkdirSync(join(dir, 'queue.jsonl.is-a-folder'));
  const q = new HeldQueue(dir, { wisp: 'fam', queueBytes: 2000, queueEntries: 50 });
  q.file = join(dir, 'queue.jsonl.is-a-folder');
  assert.equal(q.add('frame', { raw: 'a' }, { tab: 't' }), false, 'without a link it is lost, and that is said');
  const sent = [];
  q.linkReady((l) => sent.push(JSON.parse(l)), pair().publicKey);
  assert.equal(q.add('frame', { raw: 'b' }, { tab: 't' }), true);
  assert.deepEqual(sent.map((e) => [e.n, e.k]), [[1, 'log'], [2, 'frame']], 'no gap, and the note goes first');
  rmSync(dir, { recursive: true });
});

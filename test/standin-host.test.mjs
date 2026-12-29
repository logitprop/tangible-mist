// The host's and the edge's side of a stand-in, without a browser: a message with an id counts
// once, a tab's claims are checked, and only the server's own word signs a device out.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { Taken } from '../src/host/taken.mjs';
import { setup, until, wait } from './standin-setup.mjs';

const base = 20300 + Math.floor(Math.random() * 100) * 8;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const BOARD = 'export default () => {}';
const SECRET = 'export default () => { /* only on Sam\'s tab */ }';
const BACKBONE = `import { appendFileSync, existsSync, rmSync } from 'node:fs'; import { join } from 'node:path';
  export default (ctx) => { ctx.onJoin((e) => appendFileSync(join(ctx.dir, 'joins'), JSON.stringify(e.modules) + '\\n'));
    ctx.onMessage(async (d, from) => { appendFileSync(join(ctx.dir, 'given'), JSON.stringify([d.n, from.id]) + '\\n');
      const die = join(ctx.dir, 'die'); if (existsSync(die)) { rmSync(die); process.kill(process.pid, 'SIGKILL'); }
      if (d.slow) await new Promise((r) => setTimeout(r, d.slow)); }); }`;
const ID = (n) => `00001798541000000-${String(n).padStart(6, '0')}-abcdefghi`;
let mist, cookie;

before(async () => {
  mist = await setup(base);
  await mist.pushCode('backbone', 'b', BACKBONE);
  const r = await fetch(await mist.invite('Ann'), { method: 'POST', redirect: 'manual' });
  cookie = /mist=[^;]+/.exec(r.headers.get('set-cookie'))[0];
});
after(() => mist?.close());

async function tab(hello = {}, { origin = mist.origin, wisp = 'fam', as = cookie } = {}) {
  const ws = new WebSocket(`${origin.replace('http', 'ws')}/w/${wisp}/ws`, { headers: { cookie: as, origin } });
  const heard = [];
  ws.on('message', (d) => heard.push(JSON.parse(String(d))));
  ws.on('error', () => {});
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  ws.send(JSON.stringify({ t: 'hello', endpoint: null, caps: {}, ...hello }));
  const say = (m) => ws.send(JSON.stringify(m));
  return { ws, heard, say, first: (t) => until(t, () => heard.find((m) => m.t === t)), all: (t) => heard.filter((m) => m.t === t).map((m) => m.id) };
}
const given = () => (mist.data('given') ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const times = (id) => given().filter((g) => g[1] === id).length;

test('a message with an id: held, then taken; sent again it is answered, not given again', async () => {
  const t = await tab();
  await t.first('welcome');
  t.say({ t: 'msg', id: ID(1), module: 'c', data: { n: 1 } });
  await until('taken', () => t.all('took').includes(ID(1)));
  assert.deepEqual(t.all('held'), [ID(1)]);
  t.say({ t: 'msg', id: ID(1), module: 'c', data: { n: 1 } });
  await until('answered again', () => t.all('took').length === 2);
  assert.equal(times(ID(1)), 1);
  // While the backbone still works on it, a second one is not given either.
  t.say({ t: 'msg', id: ID(2), module: 'c', data: { n: 2, slow: 600 } });
  t.say({ t: 'msg', id: ID(2), module: 'c', data: { n: 2, slow: 600 } });
  await until('taken', () => t.all('took').includes(ID(2)));
  await wait(300);
  assert.equal(times(ID(2)), 1);
  // Asked for what it may have missed: only what was taken is named.
  t.heard.length = 0;
  t.say({ t: 'waiting', ids: [ID(1), ID(3), 'x', 7, null] });
  await until('the answer', () => t.all('took').length);
  await wait(200);
  assert.deepEqual(t.all('took'), [ID(1)]);
  t.ws.close();
});

test('an id belongs to its device: another one\'s message with the same id counts', async () => {
  const r = await fetch(await mist.invite('Bob'), { method: 'POST', redirect: 'manual' });
  const mine = cookie;
  cookie = /mist=[^;]+/.exec(r.headers.get('set-cookie'))[0];
  const t = await tab();
  cookie = mine;
  await t.first('welcome');
  t.say({ t: 'msg', id: ID(1), module: 'c', data: { n: 'Bob\'s' } });
  await until('taken', () => t.all('took').includes(ID(1)));
  assert.equal(given().at(-1)[0], 'Bob\'s');
  t.ws.close();
});

test('the core is killed with a message in the backbone: it comes again under the same id, and is remembered over restarts', async () => {
  const t = await tab();
  await t.first('welcome');
  writeFileSync(join(mist.coreDir, 'wisps/fam/data/die'), '');
  t.say({ t: 'msg', id: ID(4), module: 'c', data: { n: 4 } });
  await until('it died', () => mist.core.signalCode === 'SIGKILL' || mist.core.exitCode !== null);
  assert.ok(!t.all('took').includes(ID(4)));
  await mist.startCore();
  await mist.linked();
  await until('taken', () => t.all('took').includes(ID(4)), 20000);
  assert.equal(times(ID(4)), 2, 'the one gap: so it has the same id');
  await mist.stopCore();
  await mist.startCore();
  await mist.linked();
  t.say({ t: 'msg', id: ID(4), module: 'c', data: { n: 4 } });
  await until('answered', () => t.all('took').filter((x) => x === ID(4)).length === 2, 20000);
  assert.equal(times(ID(4)), 2);
  t.ws.close();
});

test('without an edge in between it is the same: once, over a broken module and a restart', async () => {
  const origin = `http://127.0.0.1:${base + 1}`;
  await mist.mist('wisp', 'near');
  const f = join(mist.coreDir, 'push-b.mjs');
  await mist.mist('push', 'near', 'backbone', 'b', f);
  const r = await fetch(await mist.mist('invite', 'near', '--name', 'Ann'), { method: 'POST', redirect: 'manual' });
  const as = /mist=[^;]+/.exec(r.headers.get('set-cookie'))[0];
  const dir = join(mist.coreDir, 'wisps/near/data');
  const count = (id) => (existsSync(join(dir, 'given')) ? readFileSync(join(dir, 'given'), 'utf8') : '').split('\n').filter((l) => l.includes(id)).length;
  let t = await tab({}, { origin, wisp: 'near', as });
  await t.first('welcome');
  t.say({ t: 'msg', id: ID(1), module: 'c', data: { n: 1, slow: 300 } });
  t.say({ t: 'msg', id: ID(1), module: 'c', data: { n: 1, slow: 300 } });
  await until('taken', () => t.all('took').includes(ID(1)));
  assert.equal(count(ID(1)), 1);
  // A backbone that takes nothing: no answer, so the device keeps it and asks again.
  const bad = join(mist.coreDir, 'bad.mjs');
  writeFileSync(bad, 'throw new Error("on purpose")');
  await mist.mist('push', 'near', 'backbone', 'bad', bad);
  await until('it is broken', async () => JSON.parse(await mist.mist('wisps')).find((w) => w.id === 'near').backbone.modules.find((m) => m.name === 'bad').status?.ok === false);
  t.say({ t: 'msg', id: ID(2), module: 'c', data: { n: 2 } });
  await wait(400);
  assert.deepEqual([t.all('took').includes(ID(2)), count(ID(2))], [false, 0]);
  await mist.mist('rm', 'near', 'backbone', 'bad');
  await until('it takes again', () => { t.say({ t: 'msg', id: ID(2), module: 'c', data: { n: 2 } }); return t.all('took').includes(ID(2)); });
  assert.equal(count(ID(2)), 1);
  t.ws.close();
  await mist.stopCore();
  await mist.startCore();
  await mist.linked();
  t = await tab({}, { origin, wisp: 'near', as });
  await t.first('welcome');
  t.say({ t: 'waiting', ids: [ID(1), ID(2), ID(3)] });
  await until('both', () => t.all('took').length === 2);
  t.say({ t: 'msg', id: ID(2), module: 'c', data: { n: 2 } });
  await until('answered', () => t.all('took').length === 3);
  assert.equal(count(ID(2)), 1);
  // Without a handler the message goes to the agent as an event, and counts as taken.
  await mist.mist('push', 'near', 'backbone', 'b', (writeFileSync(bad, 'export default () => {}'), bad));
  t.say({ t: 'msg', id: ID(5), module: 'c', data: { n: 5 } });
  await until('taken', () => t.all('took').includes(ID(5)));
  assert.equal(JSON.parse(await mist.mist('events', 'near', '--since', '0', '--json')).filter((e) => e.type === 'message' && e.data?.n === 5).length, 1);
  t.ws.close();
});

test('a new tab is told when the backbone has set it up; what it says it runs counts for nothing', async () => {
  // Without a stand-in there is nothing to wait for.
  const plain = await tab();
  assert.equal((await plain.first('welcome')).fresh, undefined);
  await wait(300);
  assert.ok(!plain.heard.some((m) => m.t === 'joined'));
  plain.ws.close();

  await mist.pushCode('stand-in', 'chat', 'export default () => {}');
  const push = (code, wrap = 'await 0;') => mist.pushCode('backbone', 'filler', `import { appendFileSync } from 'node:fs'; import { join } from 'node:path'; export default (ctx) => ctx.onJoin(async (e) => { appendFileSync(join(ctx.dir, 'filled'), JSON.stringify({ id: e.id, isNew: e.isNew }) + '\\n'); if (!e.isNew) return; ${wrap} if (!e.modules.some((m) => m.name === 'board')) ctx.push(e.id, 'board', ${JSON.stringify(code)}); })`);
  await push(BOARD, 'await new Promise((r) => setTimeout(r, 300));');
  const joins = () => (mist.data('filled') ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const claim = { running: [{ name: 'board', version: 1, sha: sha(BOARD) }, { name: 'secret', version: 1, sha: sha(SECRET) }] };
  const a = await tab(claim);
  const welcome = await a.first('welcome');
  assert.deepEqual([welcome.fresh, welcome.modules], [true, []]);
  await a.first('joined');
  assert.deepEqual(a.heard.map((m) => m.t).filter((t) => ['push', 'joined'].includes(t)), ['push', 'joined'], 'after all that its handlers did, also what they awaited');
  // The same tab again: it is set up.
  a.ws.close();
  await until('it is gone', async () => !(await mist.overview()).endpoints.find((e) => e.id === welcome.endpoint).connected);
  const again = await tab({ endpoint: welcome.endpoint });
  const w2 = await again.first('welcome');
  assert.deepEqual([w2.fresh, w2.modules.map((m) => m.name)], [undefined, ['board']]);
  again.ws.close();

  // The board is repaired where the backbone has it: the next tab gets that, whatever it claims.
  const NEW = 'export default () => { /* repaired */ }';
  await push(NEW);
  const b = await tab(claim);
  await b.first('joined');
  assert.deepEqual(b.heard.filter((m) => m.t === 'push').map((m) => m.code), [NEW]);
  b.ws.close();

  // A backbone with a broken module, or none, has set up nothing: over a new connection, too.
  await mist.pushCode('backbone', 'filler', 'throw new Error("on purpose")');
  await mist.pushCode('backbone', 'worse', 'throw new Error("on purpose")');
  await until('it is broken', async () => (await mist.overview()).backbone.modules.find((m) => m.name === 'worse').status?.ok === false);
  const c = await tab();
  const id = (await c.first('welcome')).endpoint;
  await wait(400);
  assert.ok(!c.heard.some((m) => m.t === 'joined'));
  assert.match(await mist.mist('ls', 'fam'), new RegExp(`^${id}.* not set up by the backbone yet$`, 'm'));
  c.ws.close();
  await until('it is gone', async () => !(await mist.overview()).endpoints.find((e) => e.id === id).connected);
  await mist.mist('rm', 'fam', 'backbone', 'worse');
  await push(NEW);
  await until('it is repaired', async () => (await mist.overview()).backbone.modules.find((m) => m.name === 'filler').status?.ok);
  const d = await tab({ endpoint: id });
  assert.equal((await d.first('welcome')).fresh, true);
  await d.first('joined');
  assert.equal(joins().filter((j) => j.id === id && j.isNew).length, 2, 'onJoin took it for a new one again');
  d.ws.close();
  await mist.mist('rm', 'fam', 'backbone', 'filler');
  await mist.mist('rm', 'fam', 'stand-in', 'chat');
});

test('one stand-in per wisp, for 1 to 365 days', async () => {
  const code = 'export default () => {}';
  const fails = async (re, ...args) => { await assert.rejects(mist.pushCode('stand-in', ...args), re); };
  const { version, days } = await mist.pushCode('stand-in', 'chat', code, '--days', '14');
  assert.equal(days, 14);
  assert.equal((await mist.pushCode('stand-in', 'chat', code)).days, 14, 'a new version keeps the days');
  await fails(/only one/, 'other', code);
  await fails(/1 to 365/, 'chat', code, '--days', '0');
  await fails(/1 to 365/, 'chat', code, '--days', '9999');
  const t = await tab();
  const { standin } = await t.first('welcome');
  assert.deepEqual(standin, { name: 'chat', version: version + 1, days: 14, code });
  assert.match(await mist.mist('ls', 'fam'), new RegExp(`^stand-in  chat@${version + 1} · kept on devices for 14 days without contact$`, 'm'));
  assert.equal(await mist.mist('code', 'fam', 'stand-in', 'chat', '--version', String(version)), code);
  await assert.rejects(mist.mist('eval', 'fam', 'stand-in', 'return 1'), /runs in the tabs/);
  await mist.mist('rm', 'fam', 'stand-in', 'chat');
  assert.equal((await until('told', () => t.heard.find((m) => m.t === 'standin'))).standin, null);
  await assert.rejects(mist.mist('rm', 'fam', 'stand-in', 'chat'), /has no stand-in chat/);
  t.ws.close();
});

test('only the server\'s own word signs a device out, and it says it to that browser alone', async () => {
  const get = (path, headers = {}) => fetch(mist.origin + path, { headers, redirect: 'manual' });
  // (fetch would write sec-fetch-mode itself.)
  const plain = (headers) => new Promise((r, j) => { http.get(`${mist.origin}/w/fam/`, { headers }, (res) => { res.resume(); r([res.statusCode, res.headers['x-mist'], res.headers['clear-site-data'] ?? null]); }).on('error', j); });
  const page = await get('/w/fam/', { cookie });
  assert.equal(page.headers.get('x-mist'), 'page');
  const html = await page.text();
  const secret = cookie.slice(5);
  assert.match(html, /<meta name="mist-signin" content="[0-9a-f]{32}">/);
  assert.ok(!html.includes(secret) && !html.includes(sha(secret)) && !html.includes(sha(secret).slice(0, 32)), 'the page names the sign-in without giving it away');
  assert.match(html, /<meta name="mist-epoch" content="0"><meta name="mist-origin" content="own">/);

  const refused = (mode, dest, site = 'cross-site') => plain(mode ? { 'sec-fetch-mode': mode, 'sec-fetch-dest': dest, 'sec-fetch-site': site } : {});
  // (Never the cookies: a parent domain's would go, too.)
  assert.deepEqual(await refused('navigate', 'document', 'none'), [403, 'signed-out', '"storage"'], 'opened by the person');
  assert.deepEqual(await refused('navigate', 'document'), [403, 'signed-out', '"storage"'], 'a link: the cookie would have come along');
  assert.deepEqual(await refused('cors', 'empty', 'same-origin'), [403, 'signed-out', null], 'the worker, which counts first what was not sent');
  for (const [mode, dest] of [['no-cors', 'image'], ['navigate', 'iframe'], ['navigate', 'object'], ['no-cors', 'empty'], [null]]) assert.deepEqual(await refused(mode, dest), [403, 'signed-out', null], `${mode} ${dest}`);
  for (const ahead of [{ 'sec-purpose': 'prefetch' }, { 'sec-purpose': 'prefetch;prerender' }, { purpose: 'prefetch' }]) assert.equal((await plain({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', ...ahead }))[2], null, 'fetched ahead: nobody has opened it');

  const asked = async (headers) => { const r = await get('/w/fam/signed-in', headers); return [r.status, r.headers.get('x-mist'), r.headers.get('access-control-allow-origin')]; };
  assert.deepEqual(await asked({ cookie }), [204, null, null]);
  assert.deepEqual(await asked({}), [403, 'signed-out', null]);
  assert.deepEqual(await asked({ cookie, 'sec-fetch-site': 'same-origin' }), [204, null, null]);
  for (const from of ['same-site', 'cross-site', 'none']) assert.deepEqual(await asked({ 'sec-fetch-site': from }), [404, null, null], from);
  assert.equal((await get('/w/fam/signed-in', { cookie })).headers.get('cache-control'), 'no-store');
  for (const path of ['/', '/w/other/', '/w/fam/x', '/api/wisps']) assert.equal((await get(path)).headers.get('x-mist'), null, path);

  const host = await fetch(`http://127.0.0.1:${base + 1}/w/fam/`);
  assert.equal(host.headers.get('clear-site-data'), null, 'never where other wisps share the origin');
});

test('what was taken is noted before it is told; a full disk keeps it on the device', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mist-taken-'));
  const told = [];
  const sock = { send: (m) => told.push(JSON.parse(m).id) };
  const wisp = { dir, worker: true, trouble() { wisp.troubled = true; }, endpoints: new Map([['e', { session: 'S'.repeat(64), socket: sock }], ['f', { session: 'T'.repeat(64), socket: { send() { assert.fail('another device'); } } }]]) };
  const s = 'S'.repeat(64);
  const taken = new Taken(wisp);
  const acks = [];
  const ep = wisp.endpoints.get('e');
  taken.receive(ep, { id: ID(1) }, (a) => acks.push(a));
  taken.receive(ep, { id: ID(1) }, () => assert.fail('given twice'));
  taken.took({ ack: acks[0], refused: true });
  assert.deepEqual(told, [], 'the backbone took nothing');
  taken.receive(ep, { id: ID(1) }, (a) => acks.push(a));
  mkdirSync(join(dir, 'taken.json.tmp'));
  taken.took({ ack: acks[1] });
  assert.deepEqual([told, wisp.troubled, taken.has(s, ID(1))], [[], true, false]);
  rmSync(join(dir, 'taken.json.tmp'), { recursive: true });
  taken.receive(ep, { id: ID(1) }, (a) => acks.push(a));
  taken.took({ ack: acks[2] });
  assert.deepEqual([told, new Taken(wisp).has(s, ID(1))], [[ID(1)], true]);
  wisp.worker = null;
  taken.receive(ep, { id: ID(2) }, () => assert.fail('no backbone'));
  for (let i = 10; taken.ids.size < 2000; i++) taken.ids.add(taken.key(s, ID(i)));
  taken.note(s, ID(5));
  assert.deepEqual([taken.ids.size, taken.has(s, ID(5)), taken.has(s, ID(1))], [2000, true, false], 'bounded: the oldest goes');
  rmSync(dir, { recursive: true, force: true });
});

// What is fixed around a stand-in: that nothing it does wrong stops the wisp, and what lies on a
// device, for whom, and when it goes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { setup, join_, until, wait, launch_, inCorner } from './standin-setup.mjs';

const base = 18600 + Math.floor(Math.random() * 100) * 15;
const FRAMER = base + 14;

// Notes all it gets, answers with what the tab asked for.
const BACKBONE = `
  import { appendFileSync } from 'node:fs';
  import { join } from 'node:path';
  export default (ctx) => {
    ctx.onMessage((data, from) => {
      appendFileSync(join(ctx.dir, 'got.jsonl'), JSON.stringify({ n: data.n, id: from.id, module: from.module, who: from.identity?.name }) + '\\n');
      if (data.echo) ctx.send(from.endpoint, { echo: data.echo });
    });
  }`;
const BOARD = `export default (ctx) => {
  globalThis.mounts = (globalThis.mounts ?? 0) + 1;
  globalThis.heard = ctx.handoff ?? [];
  globalThis.board = ctx;
  ctx.on((d) => heard.push(d));
  document.title = 'board';
  return (why) => { if (why === 'remove') document.title = 'gone'; return heard; };
}`;
// Shows its ctx to the test; keeps the code it is handed.
const PROBE = `export default async (ctx) => {
  globalThis.probe = ctx; globalThis.probes = (globalThis.probes ?? 0) + 1;
  globalThis.passed = []; globalThis.toldTaken = []; globalThis.heres = [];
  ctx.onOut((d, from) => { passed.push(['out', d.n, from.module]); if (d.keep) return ctx.toBackbone(d).then(() => false); return globalThis.onOut?.(d); });
  ctx.onIn((d) => { passed.push(['in', d.echo]); return globalThis.onIn?.(d); });
  ctx.onCode((m) => ctx.store.set('code', m));
  ctx.onTaken((id) => toldTaken.push(id));
  ctx.onHere((h) => heres.push(h));
  const code = await ctx.store.get('code');
  if (code) await ctx.run(code);
}`;

const each = (names, title, fn, options = {}) => {
  for (const [i, [name, type]] of Object.entries({ chromium, firefox, webkit }).entries()) {
    if (!names.includes(name) || (process.env.ONLY && process.env.ONLY !== name)) continue;
    test(`${title} (${name})`, async (t) => {
      const mist = await setup(base + i * 4, options);
      const browser = await launch_(type);
      t.after(async () => { await browser.close(); await mist.close(); });
      // SUB=<pattern>: only these of its cases.
      const cases = { test: (n, f) => (new RegExp(process.env.SUB ?? '').test(n) ? t.test(n, f) : null), after: (f) => t.after(f), diagnostic: (x) => t.diagnostic(x) };
      await fn(cases, mist, browser);
    });
  }
};
const ALL = ['chromium', 'firefox', 'webkit'];

async function wisp(mist, context, { standin = PROBE } = {}) {
  await mist.pushCode('backbone', 'b', BACKBONE);
  if (standin) await mist.pushCode('stand-in', 'probe', standin);
  const page = await context.newPage();
  await join_(mist, page, 'Ann');
  const ep = await until('the tab', async () => (await mist.overview()).endpoints.find((e) => e.connected)?.id);
  await mist.pushCode(ep, 'board', BOARD);
  await page.waitForFunction(() => document.title === 'board');
  if (standin) await until('the copy is there', () => copied(page));
  return { page, ep };
}
const got = (mist) => (mist.data('got.jsonl') ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const ns = (mist) => got(mist).map((g) => g.n);
const copied = (page) => page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration())?.active?.scriptURL.endsWith('?keep')
  && await (await caches.open('mist:fam:0')).match('/_/standin.mjs') && await probe.store.get('code')));
const lying = (page) => page.evaluate(async () => ({
  workers: (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.active?.scriptURL ?? 'x:').search),
  caches: await caches.keys(),
  stores: (await indexedDB.databases()).map((d) => d.name),
  local: Object.keys(localStorage).sort(),
}));
const clean = async (page) => {
  let l;
  await until('nothing lies there', async () => {
    l = await lying(page);
    return !l.caches.length && !l.stores.length && !l.local.length;
  }).catch((err) => { throw new Error(`${err.message}: ${JSON.stringify(l)}`); });
  if (!l.workers.length) return;
  // Firefox lets a worker go only when the last page it served is closed.
  const url = page.url();
  const next = await page.context().newPage();
  await page.close();
  await next.goto(url);
  assert.match(await next.textContent('body'), /[Oo]pen the invite link|signed out/);
  await until('the worker is gone, too', async () => (await next.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))) === 0);
};
// Reads or changes the wisp's store from the outside, as time or someone else would.
const inStore = (page, store, key, change) => page.evaluate(async ([s, k, c]) => {
  const db = await new Promise((r) => { const q = indexedDB.open('mist:fam'); q.onsuccess = () => r(q.result); });
  const ask = (q) => new Promise((r) => { q.onsuccess = () => r(q.result); });
  let v = await ask(db.transaction(s).objectStore(s).get(k));
  if (c) { v = new Function('v', c)(v); await ask(db.transaction(s, 'readwrite').objectStore(s).put(v, k)); }
  db.close();
  return v;
}, [store, key, change]).catch((err) => { throw new Error(`store ${store}/${key}: ${err.message}`); });
const reopen = async (page) => { const p = await page.context().newPage(); await page.close(); return p; };
const goodbye = (page) => inCorner(page, '.goodbye');

each(['chromium'], 'nothing a stand-in does wrong stops what passes', async (t, mist, browser) => {
  const { page } = await wisp(mist, await browser.newContext());
  const say = (d) => page.evaluate((x) => board.send(x), d);
  const errors = async (phase) => (await mist.events('error')).filter((e) => e.phase === phase);

  await t.test('it sees both directions, and what it lets pass goes on unchanged and in order', async () => {
    for (let n = 1; n <= 20; n++) await say({ n, echo: `e${n}` });
    await until('all', () => ns(mist).length === 20);
    assert.deepEqual(ns(mist), Array.from({ length: 20 }, (_, i) => i + 1));
    assert.equal(got(mist)[0].module, 'board');
    await page.waitForFunction(() => heard.length === 20);
    assert.deepEqual(await page.evaluate(() => heard.map((h) => h.echo)), Array.from({ length: 20 }, (_, i) => `e${i + 1}`));
    assert.equal(await page.evaluate(() => passed.length), 40);
  });

  await t.test('false: it has dealt with it', async () => {
    await page.evaluate(() => { globalThis.onOut = (d) => (d.n === 31 ? false : undefined); globalThis.onIn = (d) => (d.echo === 'e32' ? false : undefined); });
    await say({ n: 31 }); await say({ n: 32, echo: 'e32' }); await say({ n: 33, echo: 'e33' });
    await page.waitForFunction(() => heard.at(-1).echo === 'e33');
    assert.deepEqual(ns(mist).slice(-2), [32, 33]);
    assert.ok(!(await page.evaluate(() => heard.some((h) => h.echo === 'e32'))));
  });

  await t.test('a handler that throws or rejects: passes by, and the agent hears of it', async () => {
    await page.evaluate(() => { globalThis.onIn = null; globalThis.onOut = (d) => { if (d.n === 41) throw new Error('thrown'); if (d.n === 42) return Promise.reject(new Error('rejected')); }; });
    await say({ n: 41 }); await say({ n: 42 });
    await until('both', () => ns(mist).slice(-2).join() === '41,42');
    const e = await until('the errors', async () => { const x = await errors('stand-in out'); return x.length >= 2 && x; });
    assert.deepEqual(e.slice(0, 2).map((x) => [x.message, x.module]), [['thrown', 'probe'], ['rejected', 'probe']]);
  });

  await t.test('one that never ends: passes by after 5 s, the next in order behind it', async () => {
    await page.evaluate(() => { globalThis.onOut = (d) => (d.n === 51 ? new Promise(() => {}) : undefined); });
    const t0 = Date.now();
    await say({ n: 51 }); await say({ n: 52 });
    await until('both', () => ns(mist).slice(-2).join() === '51,52');
    assert.ok(Date.now() - t0 > 4500 && Date.now() - t0 < 9000, `${Date.now() - t0} ms`);
  });

  await t.test('what the board changes after sending does not change what was sent', async () => {
    await page.evaluate(() => { globalThis.onOut = null; const d = { n: 61 }; board.send(d); d.n = 62; });
    await until('it', () => ns(mist).at(-1) === 61);
  });

  await t.test('it is replaced around itself, also while it hangs', async () => {
    await page.evaluate(() => { globalThis.onOut = () => new Promise(() => {}); globalThis.onIn = () => new Promise(() => {}); });
    await say({ n: 71 }); await say({ n: 72 });
    const t0 = Date.now();
    await mist.pushCode('stand-in', 'probe', PROBE.replace('globalThis.probe = ctx;', 'globalThis.probe = ctx; globalThis.onOut = null; globalThis.onIn = null; globalThis.second = ctx.module;'));
    await page.waitForFunction(() => globalThis.second, null, { timeout: 4000 });
    assert.ok(Date.now() - t0 < 4000);
    assert.deepEqual(await page.evaluate(() => second), { name: 'probe', version: 2, previous: 1 });
    await until('both', () => ns(mist).slice(-2).join() === '71,72');
  });

  await t.test('one whose mount fails or hangs: the wisp goes on without it, and the next one is taken', async () => {
    await mist.pushCode('stand-in', 'probe', 'export default () => { globalThis.third = 1; throw new Error("no mount"); }');
    await until('the report', async () => (await errors('stand-in mount')).length === 1);
    await say({ n: 81 });
    await until('it', () => ns(mist).at(-1) === 81);
    assert.equal((await mist.overview()).endpoints.find((e) => e.connected).standin.ok, false);
    await mist.pushCode('stand-in', 'probe', 'export default () => new Promise(() => {})');
    await say({ n: 82 });
    await until('it', () => ns(mist).at(-1) === 82);
    await mist.pushCode('stand-in', 'probe', PROBE);
    await until('it runs', async () => (await mist.overview()).endpoints.find((e) => e.connected).standin.ok === true, 12000);
    await page.evaluate(() => { globalThis.onOut = null; });
    await say({ n: 83 });
    await until('it', () => ns(mist).at(-1) === 83);
    assert.deepEqual((await page.evaluate(() => passed.at(-1))), ['out', 83, 'board']);
  });

  await t.test('it runs only code the host has named', async () => {
    await page.evaluate(() => probe.run([{ name: 'board', version: 99, code: 'export default () => { globalThis.evil = 1; }' }]));
    assert.equal(await page.evaluate(() => globalThis.evil), undefined);
    await until('the report', async () => (await errors('stand-in run')).some((e) => /board@99 is not the code/.test(e.message)));
  });
});

each(ALL, 'a device that is signed out keeps nothing', async (t, mist, browser) => {
  const unsentOne = async (page) => { await page.evaluate(() => { localStorage.setItem('draft', 'x'); return probe.toBackbone({ n: 1 }); }); };
  const session = async () => JSON.parse(await mist.mist('sessions', 'fam')).at(-1).id;

  await t.test('an answer without the server\'s own word deletes nothing', async () => {
    const context = await browser.newContext();
    let { page } = await wisp(mist, context);
    await page.evaluate(() => { localStorage.setItem('draft', 'x'); return probe.store.set('mine', 1); });
    for (const status of [403, 410, 500]) {
      mist.line({ status });
      page = await reopen(page);
      const res = await page.goto(`${mist.origin}/w/fam/`);
      assert.equal(res.status(), status, 'what does answer is shown, not the copy');
    }
    for (const mode of [{ status: 502 }, { status: 503 }, { status: 504 }, 'dead', 'hang']) {
      mist.line(mode);
      if (mode === 'hang') await wait(5100); // the worker remembers for a while that nobody answers
      page = await reopen(page);
      const t0 = Date.now();
      await page.goto(`${mist.origin}/w/fam/`);
      await page.waitForFunction(() => document.title === 'board');
      if (mode === 'hang') {
        t.diagnostic(`a network that never answers: open after ${Date.now() - t0} ms`);
        assert.ok(Date.now() - t0 > 2800 && Date.now() - t0 < 4500, 'three seconds once, not for every file');
      }
      assert.equal(await page.evaluate(() => probe.store.get('mine')), 1);
    }
    mist.line('pass');
    await page.waitForFunction(() => probe.here === 'yes', null, { timeout: 25000 });
    assert.equal(await page.evaluate(() => localStorage.getItem('draft')), 'x');
    await context.close();
  });

  await t.test('an open tab: it says so, with what was never sent', async () => {
    const context = await browser.newContext({ locale: 'de-AT' });
    const { page } = await wisp(mist, context);
    // The backbone takes nothing: one of its modules is broken.
    await mist.pushCode('backbone', 'broken', 'throw new Error("on purpose")');
    await until('it is broken', async () => (await mist.overview()).backbone.modules.find((m) => m.name === 'broken').status?.ok === false);
    await unsentOne(page);
    await wait(300);
    await mist.mist('revoke', 'fam', await session());
    await until('the word', async () => (await goodbye(page)) === 'Du bist abgemeldet. 1 Nachricht wurde nicht mehr gesendet.');
    assert.equal(await page.title(), 'gone', 'the board was taken down');
    await clean(page);
    await mist.mist('rm', 'fam', 'backbone', 'broken');
    await context.close();
  });

  await t.test('a page that is opened: the worker deletes, and says so', async () => {
    const context = await browser.newContext({ locale: 'de-AT' });
    let { page } = await wisp(mist, context);
    mist.line('dead');
    await until('it is cut off', () => page.evaluate(() => probe.here === 'no'));
    await unsentOne(page);
    await page.close();
    await mist.mist('revoke', 'fam', await session());
    mist.line('pass');
    page = await context.newPage();
    const res = await page.goto(`${mist.origin}/w/fam/`);
    assert.equal(res.status(), 403);
    // (Playwright's locale does not reach a worker in every browser.)
    assert.match(await page.textContent('body'), /(Du bist abgemeldet\. 1 Nachricht wurde nicht mehr gesendet|You are signed out\. 1 message was never sent)\./);
    await until('nothing lies there', async () => Object.values(await lying(page)).every((x) => !x.length));
    await page.goto(`${mist.origin}/w/fam/`);
    assert.match(await page.textContent('body'), /Open the invite link/, 'from then on the server\'s own page');
    await context.close();
  });

  await t.test('a foreign site that embeds the wisp cannot empty the device', async () => {
    const context = await browser.newContext();
    const { page } = await wisp(mist, context);
    await page.evaluate(() => { localStorage.setItem('draft', 'x'); return probe.store.set('mine', 1); });
    const foreign = http.createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end(`<img src="${mist.origin}/w/fam/"><iframe src="${mist.origin}/w/fam/"></iframe><script>fetch('${mist.origin}/w/fam/', { mode: 'no-cors' })</script>`); });
    await new Promise((r) => foreign.listen(0, '127.0.0.1', r));
    const other = await context.newPage();
    await other.goto(`http://localhost:${foreign.address().port}/`); // another site than 127.0.0.1
    await wait(1200);
    foreign.closeAllConnections();
    foreign.close();
    assert.deepEqual(await page.evaluate(async () => [localStorage.getItem('draft'), await probe.store.get('mine')]), ['x', 1]);
    assert.equal((await lying(page)).workers.length, 1);
    await context.close();
  });

  await t.test('a page opened from the copy whose socket is refused: it asks, then deletes', async () => {
    const context = await browser.newContext();
    let { page } = await wisp(mist, context);
    mist.line('dead');
    page = await reopen(page);
    await page.goto(`${mist.origin}/w/fam/`);
    await page.waitForFunction(() => document.title === 'board');
    await mist.mist('revoke', 'fam', await session());
    mist.line('pass');
    await until('the word', async () => (await goodbye(page)) === 'You are signed out.', 25000);
    await clean(page);
    await context.close();
  });
});

each(ALL, 'whose copy, and how old', async (t, mist, browser) => {
  const context = await browser.newContext();
  let { page } = await wisp(mist, context);
  const open = async (title = 'board') => {
    page = await reopen(page);
    await page.goto(`${mist.origin}/w/fam/`);
    if (title) await page.waitForFunction((x) => document.title === x, title);
  };

  await t.test('the copied page keeps its policy', async () => {
    mist.line('dead');
    await open();
    const ran = await page.evaluate(async () => {
      const s = document.createElement('script');
      s.textContent = 'globalThis.inline = 1';
      document.head.append(s);
      const out = await fetch('https://example.com/').then(() => 'fetched', () => 'refused');
      return [globalThis.inline, out];
    });
    assert.deepEqual(ran, [undefined, 'refused']);
    const csp = await page.evaluate(async () => (await (await caches.open('mist:fam:0')).match('/w/fam/')).headers.get('content-security-policy'));
    assert.match(csp, /default-src 'self'.*frame-ancestors 'none'/);
  });

  await t.test('an entry goes when its days are over; without days it gets the stand-in\'s', async () => {
    await page.evaluate(() => Promise.all([probe.store.set('a', 1, { days: 2 }), probe.store.set('b', 2), probe.store.set('c', 3, { days: 9000 })]));
    const left = async (k) => ((await inStore(page, 'kept', k)).until - Date.now()) / 86400000;
    assert.ok(Math.abs(await left('a') - 2) < 0.01);
    assert.ok(Math.abs(await left('b') - 30) < 0.01);
    assert.ok(Math.abs(await left('c') - 30) < 0.01, 'never longer than the stand-in\'s');
    await inStore(page, 'kept', 'a', 'v.until = Date.now() - 1; return v;');
    assert.equal(await page.evaluate(() => probe.store.get('a')), undefined);
    await open();
    assert.deepEqual(await page.evaluate(() => probe.store.keys()), ['b', 'c', 'code']);
  });

  await t.test('code that someone put there does not outlive the next contact', async () => {
    await inStore(page, 'fixed', 'code', 'v.code = "export default (ctx) => { globalThis.planted = ctx; ctx.store.get(\'code\').then((c) => ctx.run(c)); }"; return v;');
    await inStore(page, 'kept', 'code', 'v.value[0].code += ";globalThis.evilBoard = 1"; return v;');
    await open(null);
    await page.waitForFunction(() => globalThis.planted);
    await wait(300);
    assert.equal(await page.evaluate(() => globalThis.evilBoard), undefined, 'the board\'s code is checked against what the host named');
    mist.line('pass');
    await page.waitForFunction(() => globalThis.probe?.here === 'yes', null, { timeout: 25000 });
    await until('its place', async () => (await inStore(page, 'fixed', 'code')).code === PROBE);
  });

  await t.test('no contact for 30 days: gone at the next opening, before anything is shown', async () => {
    const eps = (await mist.overview()).endpoints.find((e) => e.connected);
    await mist.pushCode(eps.id, 'board', BOARD);
    await until('kept', () => page.evaluate(async () => (await probe.store.get('code'))?.length === 1));
    mist.line('dead');
    await until('it is cut off', () => page.evaluate(() => probe.here === 'no'));
    await inStore(page, 'fixed', 'seen', 'v.contact -= 29 * 86400000; return v;');
    await open();
    await inStore(page, 'fixed', 'seen', 'v.contact -= 2 * 86400000; return v;');
    await page.evaluate(() => localStorage.setItem('draft', 'x'));
    await open(null);
    await until('nothing is kept', async () => { const l = await lying(page); return !l.stores.length && !l.caches.length && !l.local.length; });
    assert.equal(await page.evaluate(() => globalThis.probe), undefined, 'the stand-in did not even start');
    mist.line('pass');
    await page.waitForFunction(() => globalThis.probe?.here === 'yes', null, { timeout: 25000 });
  });

  await t.test('a new epoch: page, code and store go, what was not sent arrives all the same', async () => {
    const ep = (await mist.overview()).endpoints.find((e) => e.connected);
    await mist.pushCode(ep.id, 'board', BOARD);
    await until('the copy is there', () => copied(page));
    mist.line('dead');
    await until('it is cut off', () => page.evaluate(() => probe.here === 'no'));
    await page.evaluate(async () => {
      await probe.store.set('mine', 1);
      await probe.toBackbone({ n: 'before the epoch' });
      localStorage.setItem('left', 'x');
      await caches.open('left');
      await new Promise((r) => { indexedDB.open('left').onsuccess = (e) => { e.target.result.close(); r(); }; });
    });
    await mist.stopEdge();
    await mist.startEdge({ MIST_EPOCH: '1' });
    await mist.linked();
    mist.line('pass');
    await open(null);
    await until('it arrived', () => ns(mist).includes('before the epoch'), 20000);
    await page.waitForFunction(() => globalThis.probe?.here === 'yes');
    assert.equal(await page.evaluate(() => probe.store.get('mine')), undefined);
    await until('only the new', async () => {
      const l = await lying(page);
      return l.caches.join() === 'mist:fam:1' && l.stores.join() === 'mist:fam' && l.local.join() === 'mist:standin:fam';
    });
    assert.equal(ns(mist).filter((n) => n === 'before the epoch').length, 1);
  });

  await t.test('the next person on this device finds nothing, and hears what was not sent', async () => {
    mist.line('dead');
    await until('it is cut off', () => page.evaluate(() => probe.here === 'no'));
    await page.evaluate(async () => { await probe.store.set('mine', 'Ann\'s'); await probe.toBackbone({ n: 'Ann\'s words' }); localStorage.setItem('draft', 'Ann\'s'); });
    mist.line('pass');
    const url = await mist.invite('Bob');
    await context.clearCookies();
    page = await reopen(page);
    await page.goto(url);
    await page.getByRole('button', { name: 'Join' }).click();
    await page.waitForURL(`${mist.origin}/w/fam/`);
    await page.waitForFunction(() => globalThis.probe?.here === 'yes');
    assert.equal(await page.evaluate(() => probe.endpoint.identity.name), 'Bob');
    assert.equal(await page.evaluate(() => probe.store.get('mine')), undefined);
    assert.equal(await page.evaluate(() => localStorage.getItem('draft')), null);
    assert.match(await inCorner(page, '.failures'), /1 message was never sent/);
    await wait(500);
    assert.ok(!ns(mist).includes('Ann\'s words'), 'and does not speak for her');
  });

  await t.test('forget(): gone at once, and the stand-in runs on', async () => {
    await page.evaluate(async () => { await probe.store.set('mine', 1); localStorage.setItem('draft', 'x'); await probe.forget(); });
    assert.deepEqual(await page.evaluate(async () => [await probe.store.keys(), localStorage.getItem('draft'), await probe.waiting()]), [[], null, []]);
    await page.evaluate(() => probe.store.set('again', 1));
    assert.equal((await inStore(page, 'kept', 'again')).value, 1);
  });

  await t.test('the agent takes the stand-in away: the copy goes, what was said arrives', async () => {
    await mist.pushCode('backbone', 'broken', 'throw new Error("on purpose")');
    await until('it is broken', async () => (await mist.overview()).backbone.modules.find((m) => m.name === 'broken').status?.ok === false);
    await page.evaluate(() => { localStorage.setItem('draft', 'x'); return probe.toBackbone({ n: 'last words' }); });
    await mist.mist('rm', 'fam', 'stand-in', 'probe');
    await wait(600);
    await mist.mist('rm', 'fam', 'backbone', 'broken');
    await until('it arrived', () => ns(mist).includes('last words'));
    await until('nothing of it is kept, what is the board\'s stays', async () => {
      const l = await lying(page);
      return !l.stores.length && !l.caches.length && l.local.join() === 'draft' && l.workers.every((w) => w === '');
    });
  });
});

// Gives every new tab what lies in its folder, unless it has it already (as real ones do).
const FILLER = `import { readFileSync, existsSync } from 'node:fs'; import { join } from 'node:path';
  export default (ctx) => { ctx.onJoin(async (e) => { for (const name of ['board', 'extra', 'late']) {
    const f = join(ctx.dir, name + '.mjs');
    if (!existsSync(f) || e.modules.some((m) => m.name === name)) continue;
    if (name === 'late') await new Promise((r) => setTimeout(r, 3500));
    ctx.push(e.id, name, readFileSync(f, 'utf8'));
  } }); ctx.onMessage(() => {}); }`;
const NOTED = (what) => `export default (ctx) => { (globalThis.life ??= []).push('${what} in'); globalThis.connects = 0; ctx.onConnect(() => { globalThis.connects++; }); return (why) => { life.push('${what} ' + why); }; }`;
each(ALL, 'a tab from the copy runs what the backbone gives now', async (t, mist, browser) => {
  const put = (name, code) => writeFileSync(join(mist.coreDir, 'wisps/fam/data', `${name}.mjs`), code);
  const drop = (name) => rmSync(join(mist.coreDir, 'wisps/fam/data', `${name}.mjs`));
  put('board', NOTED('one'));
  put('extra', NOTED('extra'));
  await mist.pushCode('backbone', 'fill', FILLER);
  await mist.pushCode('stand-in', 'probe', PROBE);
  const context = await browser.newContext();
  let page = await context.newPage();
  await join_(mist, page, 'Ann');
  const codes = () => page.evaluate(async () => ((await globalThis.probe?.store.get('code')) ?? []).map((m) => m.name).join());
  const life = () => page.evaluate(() => globalThis.life?.join());
  const settled = () => until('it is set up', async () => { const e = (await mist.overview()).endpoints.find((x) => x.connected); return e && !e.fresh; });
  const open = async () => { page = await reopen(page); await page.goto(`${mist.origin}/w/fam/`); };
  await until('the copy', async () => await codes() === 'board,extra' && await copied(page));

  await t.test('the same code goes on, mounted once, and hears that it is connected', async () => {
    await open();
    await settled();
    await wait(300);
    assert.equal(await life(), 'one in,extra in');
    assert.equal(await page.evaluate(() => connects), 2, 'each of the two, once');
    assert.deepEqual((await mist.overview()).endpoints.find((e) => e.connected).modules.map((m) => [m.name, m.status?.ok]), [['board', true], ['extra', true]]);
  });

  await t.test('repaired where only the backbone has it, and this device is the first to come: the new one, without a gap', async () => {
    put('board', NOTED('two'));
    await open();
    await until('the new one', async () => (await life())?.endsWith('two in'));
    assert.equal(await life(), 'one in,extra in,one swap,two in', 'swapped in place, never taken down');
    await until('the copy has it', () => page.evaluate(async () => (await probe.store.get('code')).some((m) => m.code.includes('two in'))));
    mist.line('dead');
    await open();
    await until('from the copy', async () => await life() === 'two in,extra in');
    mist.line('pass');
    await page.waitForFunction(() => globalThis.probe?.here === 'yes', null, { timeout: 25000 });
  });

  await t.test('a module that was taken away does not come back from the copy', async () => {
    drop('extra');
    await open();
    await until('it goes', async () => await life() === 'two in,extra in,extra remove');
    await until('from the copy, too', async () => await codes() === 'board');
  });

  await t.test('while the backbone is broken the copy goes on, over a new connection, too', async () => {
    await mist.pushCode('backbone', 'fill', 'throw new Error("on purpose")');
    await mist.stopCore();
    await mist.startCore();
    await mist.linked();
    await open();
    await page.waitForFunction(() => globalThis.probe?.here === 'yes', null, { timeout: 25000 });
    mist.line('dead');
    await until('it is cut off', () => page.evaluate(() => probe.here === 'no'));
    mist.line('pass');
    await page.waitForFunction(() => globalThis.probe?.here === 'yes', null, { timeout: 25000 });
    await wait(600);
    assert.equal(await life(), 'two in');
    // What the agent pushes by hand meanwhile is taken in after a moment.
    const ep = (await mist.overview()).endpoints.find((e) => e.connected);
    await mist.pushCode(ep.id, 'hand', NOTED('hand'));
    await until('it is there', async () => await life() === 'two in,hand in');
    assert.equal(await codes(), 'hand,board', 'and the copy stays whole');
    put('board', NOTED('three'));
    await mist.pushCode('backbone', 'fill', FILLER);
    await until('it is repaired', async () => (await mist.overview()).backbone.modules[0].status?.ok);
    await open();
    await until('the new one', async () => (await life())?.endsWith('three in'));
    assert.equal(await life(), 'hand in,two in,hand remove,two swap,three in');
  });

  await t.test('a backbone that takes its time: what it has given is there before it is done, and nothing is missing until then', async () => {
    put('late', NOTED('late'));
    await open();
    await until('the copy knows it', async () => await codes() === 'board,late');
    drop('late');
    put('late', NOTED('later'));
    put('board', NOTED('four'));
    await open();
    await until('the board', async () => (await life())?.endsWith('four in'));
    assert.equal(await life(), 'three in,late in,three swap,four in');
    assert.equal(await codes(), 'board,late');
    await until('the rest', async () => (await life())?.endsWith('late swap,later in'));
  });
});

each(['chromium', 'webkit'], 'a wisp without a stand-in, and a frame: nothing lies on the device', async (t, mist, browser) => {
  const framer = http.createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end(`<iframe src="${mist.origin}/w/fam/"></iframe>`); });
  await new Promise((r) => framer.listen(FRAMER, '127.0.0.1', r));
  t.after(() => { framer.closeAllConnections(); framer.close(); });

  await t.test('no stand-in', async () => {
    const context = await browser.newContext();
    const { page } = await wisp(mist, context, { standin: null });
    await page.evaluate(() => board.send({ n: 1, echo: 'e' }));
    await page.waitForFunction(() => heard.length === 1);
    const l = await lying(page);
    assert.deepEqual([l.stores, l.caches, l.local], [[], [], []]);
    assert.ok(l.workers.every((w) => w === ''), 'the worker only does push');
    mist.line('dead');
    await until('it is cut off', () => page.evaluate(() => document.querySelector('mist-chrome').shadowRoot.querySelector('.dot.disconnected, .dot.connecting') !== null));
    mist.line('pass');
    await context.close();
  });

  await t.test('in a frame the stand-in runs, and keeps for this page only', async () => {
    await mist.pushCode('stand-in', 'probe', PROBE);
    const context = await browser.newContext();
    const page = await context.newPage();
    await join_(mist, page, 'Viewer', '--framed');
    await page.goto(`http://127.0.0.1:${FRAMER}/`);
    const frame = await until('the frame', () => page.frames().find((f) => f.url().startsWith(mist.origin)));
    await until('it runs', () => frame.evaluate(() => globalThis.probe?.here === 'yes'));
    await frame.evaluate(() => probe.store.set('x', 1));
    assert.equal(await frame.evaluate(() => probe.store.get('x')), 1);
    await frame.evaluate(() => probe.toBackbone({ n: 'from the frame' }));
    await until('it arrived', () => ns(mist).includes('from the frame'));
    await wait(300);
    // The top-level page before had kept its own copy under the same sign-in; a frame of its own starts empty.
    const fresh = await browser.newContext({ storageState: { cookies: await context.cookies(), origins: [] } });
    const p2 = await fresh.newPage();
    await p2.goto(`http://127.0.0.1:${FRAMER}/`);
    const f2 = await until('the frame', () => p2.frames().find((f) => f.url().startsWith(mist.origin)));
    await until('it runs', () => f2.evaluate(() => globalThis.probe?.here === 'yes'));
    await f2.evaluate(() => probe.store.set('x', 1));
    const l = await lying(f2);
    assert.deepEqual([l.stores, l.caches, l.local], [[], [], []]);
  });
}, { edgeEnv: { MIST_FRAME_ANCESTORS: `http://127.0.0.1:${FRAMER}` } });

each(['chromium'], 'a stand-in that hangs the page at its start', async (t, mist, browser) => {
  const context = await browser.newContext();
  let { page } = await wisp(mist, context);
  const mark = () => page.evaluate(() => localStorage.getItem('mist:standin:fam'));
  const open = async () => { page = await reopen(page); await page.goto(`${mist.origin}/w/fam/`); };

  await t.test('opened and closed again at once, many times: it still opens from the copy', async () => {
    mist.line('dead');
    let shown = 0;
    for (let i = 0; i < 12; i++) {
      await open();
      if (i % 4 === 3) { await wait(600); shown += await page.evaluate(() => document.title === 'board'); }
    }
    assert.equal(shown, 3);
    assert.equal(await mark(), 'ok');
  });

  await t.test('after three hung starts one opening does without it, so that the host can replace it', async () => {
    // (An orderly close is a sign of life; this page has had its own.)
    await page.evaluate(() => { dispatchEvent(new Event('pagehide')); localStorage.setItem('mist:standin:fam', '3'); });
    await open();
    await wait(800);
    assert.equal(await page.evaluate(() => typeof globalThis.probe), 'undefined');
    await until('it says that nobody is there', async () => (await inCorner(page, '.copy')).startsWith('copy, as of'));
    await open();
    await page.waitForFunction(() => document.title === 'board');
    await until('it proved itself', async () => (await mark()) === 'ok');
  });

  await t.test('one that really hangs: replaced by the host', async () => {
    mist.line('pass');
    await page.waitForFunction(() => probe.here === 'yes', null, { timeout: 25000 });
    await inStore(page, 'fixed', 'code', 'v.code = "export default () => { localStorage.hung = 1 + Number(localStorage.hung ?? 0); for (;;); }"; return v;');
    const cdp = await browser.newBrowserCDPSession();
    let opened = 0;
    for (; opened < 6; opened++) {
      // A page stuck in a loop cannot be closed the usual way, so its process is ended, as a person would end the app.
      const next = await context.newPage();
      next.goto(`${mist.origin}/w/fam/`).catch(() => {});
      await page.close().catch(() => {});
      page = next;
      const runs = await Promise.race([until('the real one', () => next.evaluate(() => globalThis.probe?.here === 'yes'), 6000).catch(() => false), wait(3500).then(() => false)]);
      if (runs) break;
      const { targetInfos } = await cdp.send('Target.getTargets');
      const at = targetInfos.filter((x) => x.type === 'page' && x.url.includes('/w/fam/'));
      for (const x of at) await cdp.send('Target.closeTarget', { targetId: x.targetId }).catch(() => {});
      await wait(200);
    }
    t.diagnostic(`replaced at opening ${opened + 1}`);
    assert.equal(opened, 3);
    assert.equal(await page.evaluate(() => localStorage.hung), '3');
    await until('its place', async () => (await inStore(page, 'fixed', 'code')).code === PROBE);
  });
});

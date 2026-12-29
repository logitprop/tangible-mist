// What another app shares with an installed wisp: a form the service worker takes on the device.
// Android's share sheet sends the same kind of request as the website here, which is also what
// makes every share only a draft.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium, firefox, webkit } from 'playwright';
import { setup, join_, until, wait, launch_, inCorner } from './standin-setup.mjs';

const base = 22200 + Math.floor(Math.random() * 100) * 12;
const BOARD = `export default (ctx) => {
  globalThis.shares = []; globalThis.board = ctx;
  ctx.onShare(async (s) => { shares.push(s); s.read = await Promise.all(s.files.map(async (f) => [f.name, f.type, f.size > 1000 ? f.size : await f.text()])); });
  document.title = 'board';
}`;
const STANDIN = `export default async (ctx) => {
  globalThis.standin = ctx; ctx.onCode((m) => ctx.store.set('code', m));
  const code = await ctx.store.get('code'); if (code) await ctx.run(code);
}`;
for (const [i, [name, type]] of Object.entries({ chromium, firefox, webkit }).entries()) {
  if (process.env.ONLY && process.env.ONLY !== name) continue;
  test(`sharing from other apps (${name})`, async (t) => {
    const mist = await setup(base + i * 4);
    const browser = await launch_(type);
    const site = http.createServer((q, res) => {
      res.setHeader('content-type', 'text/html');
      const frame = q.url.includes('frame');
      const where = q.url.includes('elsewhere') ? 'elsewhere' : 'share';
      res.end(`<iframe name="f"></iframe><form method="post" enctype="multipart/form-data" action="${mist.origin}/w/fam/${where}" ${frame ? 'target="f"' : ''}>
        <input name="title"><input name="text"><input name="url"><input name="files" type="file" multiple><input name="other" value="x"><button>go</button></form>`);
    });
    await new Promise((r) => site.listen(0, '127.0.0.1', r));
    t.after(async () => { site.closeAllConnections(); site.close(); await browser.close(); await mist.close(); });
    const context = await browser.newContext({ locale: 'de-AT' });
    let page = await context.newPage();
    const manifest = () => page.evaluate(() => fetch('/w/fam/manifest.webmanifest', { cache: 'no-store' }).then((r) => r.json()));
    const share = async ({ text = '', title = '', files = [], path = '/' } = {}) => {
      const p = await context.newPage();
      await p.goto(`http://localhost:${site.address().port}${path}`);
      await p.fill('[name=text]', text);
      await p.fill('[name=title]', title);
      if (files.length) await p.setInputFiles('[name=files]', files);
      await p.click('button');
      return p;
    };
    const open = async () => { const p = await context.newPage(); await p.goto(`${mist.origin}/w/fam/`); await p.waitForFunction(() => document.title === 'board'); await wait(200); return p; };
    const seen = (p) => p.evaluate(() => shares.map((s) => [s.title, s.text, s.read]));

    await mist.pushCode('backbone', 'b', 'export default (ctx) => { ctx.onMessage(() => {}); }');
    await mist.mist('app', 'fam', '--share', 'application/pdf, image/*');
    for (const bad of ['javascript:x', 'image/*,x"y', 'IMAGE/png', '*/*']) await assert.rejects(mist.mist('app', 'fam', '--share', bad), /kinds of files/, bad);
    await join_(mist, page, 'Ann');

    await t.test('offered only where a stand-in is there to take it', async () => {
      assert.equal((await manifest()).share_target, undefined);
      await mist.pushCode('stand-in', 's', STANDIN);
      await until('the manifest', async () => (await manifest()).share_target);
      assert.deepEqual((await manifest()).share_target, {
        action: '/w/fam/share', method: 'POST', enctype: 'multipart/form-data',
        params: { title: 'title', text: 'text', url: 'url', files: [{ name: 'files', accept: ['application/pdf', 'image/*'] }] },
      });
      const ep = (await mist.overview()).endpoints.find((e) => e.connected).id;
      await mist.pushCode(ep, 'board', BOARD);
      await until('the copy', () => page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).active?.scriptURL.endsWith('?keep') && Boolean(await globalThis.standin?.store.get('code'))));
    });

    await t.test('a file arrives in the wisp, not at the edge, and stays until it is done', async () => {
      mist.asked.length = 0;
      const p = await share({ title: 'Rechnung', text: 'schau', files: [{ name: 'a.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1') }, { name: 'b.png', mimeType: 'image/png', buffer: Buffer.from('png') }] });
      await p.waitForFunction(() => globalThis.shares?.[0]?.read);
      assert.equal(p.url(), `${mist.origin}/w/fam/`, 'and the address says nothing of it');
      assert.deepEqual(await seen(p), [['Rechnung', 'schau', [['a.pdf', 'application/pdf', '%PDF-1'], ['b.png', 'image/png', 'png']]]]);
      assert.ok(!mist.asked.some((x) => x.startsWith('/w/fam/share')), 'the form did not leave the device');
      const second = await p.evaluate(async () => { const got = []; standin.onShare((s) => got.push(s.title)); await new Promise((r) => setTimeout(r, 300)); return [got, shares.length]; });
      assert.deepEqual(second, [['Rechnung'], 1], 'another module that asks gets it, too; the first one not again');
      await p.close();
      const again = await open();
      assert.equal((await seen(again)).length, 1, 'again after a reload');
      await again.evaluate(() => shares[0].done());
      await again.close();
      const after = await open();
      assert.deepEqual(await seen(after), []);
      await after.close();
    });

    await t.test('it works without a network', async () => {
      mist.line('dead');
      const p = await share({ text: 'im Zug' });
      await p.waitForFunction(() => globalThis.shares?.length);
      assert.equal((await seen(p))[0][1], 'im Zug');
      await p.evaluate(() => shares[0].done());
      await p.close();
      mist.line('pass');
    });

    await t.test('at most five wait, the oldest goes; after a day none is left', async () => {
      for (let n = 1; n <= 7; n++) { const p = await share({ text: `t${n}` }); await p.waitForFunction(() => document.title === 'board'); await p.close(); }
      let p = await open();
      assert.deepEqual((await seen(p)).map((s) => s[1]), ['t3', 't4', 't5', 't6', 't7']);
      await p.evaluate(async () => {
        const db = await new Promise((r) => { indexedDB.open('mist:fam').onsuccess = (e) => r(e.target.result); });
        await new Promise((r) => { const tx = db.transaction('shares', 'readwrite'); const s = tx.objectStore('shares'); s.openCursor().onsuccess = (e) => { const c = e.target.result; if (c) { c.update({ ...c.value, until: Date.now() - 1 }); c.continue(); } }; tx.oncomplete = r; });
        db.close();
      });
      await p.close();
      p = await open();
      assert.deepEqual(await seen(p), []);
      await p.close();
    });

    await t.test('too much, nothing, or into a frame, or to another address: not taken, and the person hears why', async () => {
      const big = await share({ files: [{ name: 'big.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(21 * 1024 * 1024) }] });
      await big.waitForFunction(() => document.title === 'board');
      assert.match(await inCorner(big, '.failures'), /Zu groß zum Teilen/);
      assert.deepEqual(await seen(big), []);
      await big.close();
      const none = await share();
      await none.waitForFunction(() => document.title === 'board');
      assert.match(await inCorner(none, '.failures'), /nichts zum Teilen/);
      await none.close();
      const framed = await share({ text: 'heimlich', path: '/?frame' });
      await wait(800);
      await framed.close();
      const other = await share({ text: 'daneben', path: '/?elsewhere' });
      await until('the edge\'s own answer', async () => /Nothing here/.test(await other.textContent('body')));
      await other.close();
      const p = await open();
      assert.deepEqual(await seen(p), []);
      await p.close();
    });

    await t.test('without the worker the edge answers 404, and signing out takes shares along', async () => {
      const res = await fetch(`${mist.origin}/w/fam/share`, { method: 'POST', body: new FormData() });
      assert.equal(res.status, 404);
      const p = await share({ text: 'noch da' });
      await p.waitForFunction(() => globalThis.shares?.length);
      await mist.mist('revoke', 'fam', JSON.parse(await mist.mist('sessions', 'fam')).at(-1).id);
      await until('nothing lies there', () => p.evaluate(async () => !(await indexedDB.databases()).length));
    });
    page = null;
  });
}

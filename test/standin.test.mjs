// A wisp whose backbone is away, on a person's device: it opens, shows what was there, and keeps
// what the person says until the backbone has it. With the chat from examples/offline-chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright';
import { setup, join_, chat, until, wait, launch_, inCorner } from './standin-setup.mjs';

const base = 17300 + Math.floor(Math.random() * 100) * 12;
const types = Object.entries({ chromium, firefox, webkit }).filter(([n]) => !process.env.ONLY || n === process.env.ONLY);
for (const [i, [name, type]] of types.entries()) {
  test(`offline chat (${name})`, { concurrency: false }, async (t) => {
    const mist = await setup(base + i * 4);
    const browser = await launch_(type);
    t.after(async () => { await browser.close(); await mist.close(); });
    await chat(mist);
    const context = await browser.newContext({ locale: 'de-AT' });
    const errors = [];
    let page = await context.newPage();
    const watch = (p) => { p.on('pageerror', (e) => errors.push(String(e))); return p; };
    watch(page);
    const texts = () => page.evaluate(() => [...document.querySelectorAll('main p')].map((p) => p.textContent));
    const say = (text) => page.evaluate((x) => { document.querySelector('main input').value = x; document.querySelector('main form').requestSubmit(); }, text);
    const label = () => inCorner(page, '.copy');
    const got = () => JSON.parse(mist.data('chat.json') ?? '[]').map((m) => m.text);
    const kept = () => page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration())?.active?.scriptURL.endsWith('?keep') && await (await caches.open('mist:fam:0')).match('/_/standin.mjs')));

    await t.test('there: a message arrives, and nothing says "copy"', async () => {
      await join_(mist, page, 'Mia');
      await page.getByPlaceholder('Say something').waitFor();
      await say('hallo');
      await until('it arrived', () => got().includes('hallo'));
      await until('it is shown as delivered', async () => (await texts()).some((x) => /Mia: hallo/.test(x)) && !(await texts()).some((x) => /not delivered/.test(x)));
      assert.equal(await label(), '');
      await until('the copy is there', kept);
    });

    await t.test('nobody there: it opens with what was there, and says so', async () => {
      mist.line('dead');
      await page.close();
      page = watch(await context.newPage());
      const t0 = Date.now();
      await page.goto(`${mist.origin}/w/fam/`);
      await until('the message', async () => (await texts()).some((x) => /Mia: hallo/.test(x)));
      t.diagnostic(`${name}: open without a network after ${Date.now() - t0} ms`);
      await until('the label', async () => /^Kopie, Stand /.test(await label()), 2500);
    });

    await t.test('what is said then waits, over a closed page, and arrives once', async () => {
      await say('aus dem Garten');
      await until('it is shown as waiting', async () => (await texts()).some((x) => /aus dem Garten.*not delivered/.test(x)));
      await page.close();
      page = watch(await context.newPage());
      await page.goto(`${mist.origin}/w/fam/`);
      await until('still shown as waiting', async () => (await texts()).some((x) => /aus dem Garten.*not delivered/.test(x)));
      assert.ok(!got().includes('aus dem Garten'));
      mist.line('pass');
      await until('it arrived', () => got().includes('aus dem Garten'), 25000);
      await until('it is shown as delivered', async () => (await texts()).some((x) => /Mia: aus dem Garten/.test(x)) && !(await texts()).some((x) => /not delivered/.test(x)));
      await until('the label goes', async () => (await label()) === '');
      await wait(500);
      assert.deepEqual(got(), ['hallo', 'aus dem Garten']);
    });

    await t.test('the edge is there, its core away: opened from the copy, and what is said goes to the edge', async () => {
      await mist.stopCore();
      await page.close();
      page = watch(await context.newPage());
      await page.goto(`${mist.origin}/w/fam/`);
      await until('the messages', async () => (await texts()).length === 2);
      await say('Rechner aus');
      await until('the label', async () => /^Kopie, Stand /.test(await label()));
      assert.ok(await page.evaluate(() => { const r = document.querySelector('mist-chrome').shadowRoot; return r.querySelector('.away').contains(r.querySelector('.copy')); }), 'in the notice, not over it');
      await wait(700);
      await page.close(); // the device is gone when the core comes back
      await mist.startCore();
      await mist.linked();
      await until('it arrived all the same', () => got().includes('Rechner aus'));
      page = watch(await context.newPage());
      await page.goto(`${mist.origin}/w/fam/`);
      await until('it is shown as delivered', async () => (await texts()).some((x) => /Mia: Rechner aus/.test(x)) && !(await texts()).some((x) => /not delivered/.test(x)));
      await wait(1500);
      assert.deepEqual(got(), ['hallo', 'aus dem Garten', 'Rechner aus'], 'once, although the device did not know');
    });

    await t.test('a new tab from the copy keeps its board: nothing is mounted twice', async () => {
      const eps = (await mist.overview()).endpoints.filter((e) => e.connected);
      assert.equal(eps.length, 1);
      assert.deepEqual(eps[0].modules.map((m) => [m.name, m.status?.ok]), [['board', true]]);
      assert.equal(eps[0].standin.ok, true);
      assert.equal(await page.evaluate(() => document.querySelectorAll('main').length), 1);
    });

    assert.deepEqual(errors, []);
    const bad = (await mist.events()).filter((e) => e.type === 'error' || /^queue\./.test(e.type));
    assert.deepEqual(bad.map((e) => [e.type, e.phase, e.message ?? e.detail]), []);
  });
}

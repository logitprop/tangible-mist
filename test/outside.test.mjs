// A module may import code from another site; the agent hears of it, once.
// MIST_TEST_BROWSER=webkit or firefox runs the same test there.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as playwright from 'playwright';

const port = 7100 + Math.floor(Math.random() * 90);
const origin = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'mist-outside-'));
const sink = join(stateDir, 'agent-inbox.txt');
const env = { ...process.env, MIST_STATE: stateDir, MIST_PORT: String(port), MIST_PUBLIC_URL: origin };
delete env.MIST_URL;
const mist = async (...args) => (await promisify(execFile)(process.execPath, ['bin/mist.mjs', ...args], { env, encoding: 'utf8' })).stdout;
const events = async () => JSON.parse(await mist('events', 'demo', '--since', '0', '--json'));
const reports = async () => (await events()).filter((e) => e.type === 'outside.code');
const until = async (what, fn) => {
  for (let i = 0; i < 80; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}`);
};
const push = async (name, code) => { const f = join(stateDir, `${name}.mjs`); writeFileSync(f, code); await mist('push', 'demo', 'all', name, f); };
// Asked through the host: Playwright's WebKit can lose sight of a page that was reloaded.
const inTab = async (code) => {
  const ep = JSON.parse(await mist('wisps'))[0].endpoints.find((e) => e.connected);
  return ep ? (await mist('eval', 'demo', ep.id, code)).trim() : null;
};
let host, browser, page, site;
const other = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/javascript', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
  res.end(`export const name = ${JSON.stringify(req.url)};`);
});

before(async () => {
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  site = `http://127.0.0.1:${other.address().port}`;
  host = spawn(process.execPath, ['bin/mist.mjs', 'serve'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => host.stdout.once('data', r));
  await mist('wisp', 'demo', '--notify', `cat >> '${sink}'; echo >> '${sink}'`);
  const engine = process.env.MIST_TEST_BROWSER ?? 'chromium';
  browser = await playwright[engine].launch(engine === 'chromium' ? { args: ['--disable-gpu'] } : {});
  page = await browser.newPage();
  await page.goto((await mist('invite', 'demo', '--name', 'Alice')).trim());
  await page.click('button');
  await until('the tab', async () => (await events()).some((e) => e.type === 'endpoint.connected'));
});
after(async () => {
  await browser?.close();
  if (host.exitCode === null) { const gone = new Promise((r) => host.once('exit', r)); host.kill(); await gone; }
  other.close();
  other.closeAllConnections();
  rmSync(stateDir, { recursive: true, force: true });
});

test('what the host serves and what a page builds itself is nobody else\'s code', async () => {
  await push('own', `
    const { marked } = await import(location.origin + '/_/lib/marked@15/marked.esm.js');
    const made = await import(URL.createObjectURL(new Blob(['export default 3'], { type: 'text/javascript' })));
    export default function mount() {
      const s = document.createElement('script');
      s.textContent = 'globalThis.inline = 4';
      document.head.append(s);
      document.body.dataset.own = marked.parseInline('*x*') + made.default + globalThis.inline + new Function('return 5')();
    }`);
  await page.waitForFunction(() => document.body.dataset.own === '<em>x</em>345');
  await push('fence', "export default () => { document.body.dataset.fence = 'up'; }");
  await page.waitForFunction(() => document.body.dataset.fence === 'up');
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(await reports(), []);
});

test('an import from another site works, and wakes the agent with who asked for what', async () => {
  await push('chart', `import { name } from '${site}/chart@1'; export default () => { document.body.dataset.chart = name; };`);
  await page.waitForFunction(() => document.body.dataset.chart === '/chart@1');
  const [e] = await until('the report', async () => { const r = await reports(); return r.length && r; });
  assert.deepEqual([e.module, e.version, e.url, e.site, e.wake, e.identity.name], ['chart', 1, `${site}/chart@1`, site, true, 'Alice']);
  const inbox = await until('the wake', () => existsSync(sink) && /outside\.code/.test(readFileSync(sink, 'utf8')) && readFileSync(sink, 'utf8'));
  assert.ok(inbox.includes(`${site}/chart@1`));
  assert.match(await mist('events', 'demo', '--since', '0'), /outside\.code .*chart@1 imports http.*chart@1 \(unchecked/);
});

test('the same module and site wake nobody again, in a new version or a reloaded tab', async () => {
  await push('chart', `import { name } from '${site}/chart@2'; export default () => { document.body.dataset.chart = name; };`);
  await page.waitForFunction(() => document.body.dataset.chart === '/chart@2');
  await inTab('setTimeout(() => location.reload(), 50)');
  const all = await until('the reloaded page\'s report', async () => { const r = await reports(); return r.length > 1 && r; });
  assert.deepEqual(all.map((e) => [e.url, e.wake]), [[`${site}/chart@1`, true], [`${site}/chart@2`, false]]);
});

test('an import long after the module was mounted is noticed too', async () => {
  await push('late', `export default () => { globalThis.later = async () => { document.body.dataset.late = (await import('${site}/late')).name; }; };`);
  await until('the module', async () => /true/.test(await inTab('return typeof globalThis.later === "function"')));
  await inTab('setTimeout(() => globalThis.later(), 50)');
  await until('the late import', async () => /"?\/late/.test(await inTab('return document.body.dataset.late ?? null')));
  const e = await until('the report', async () => (await reports()).find((r) => r.url.endsWith('/late')));
  assert.deepEqual([e.wake, e.module], [true, undefined]);
  assert.equal((await events()).filter((x) => x.type === 'error').length, 0);
});

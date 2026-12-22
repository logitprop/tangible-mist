// The libraries the host serves itself: a module gets them without any outside server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { LIB_PATHS } from '../src/shared/libs.mjs';

const port = 6900 + Math.floor(Math.random() * 90);
const apiPort = port + 100;
const origin = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'mist-libs-'));
// The strict profile, so the page's policy ('self' only) is part of the test.
const env = { ...process.env, MIST_STATE: stateDir, MIST_PORT: String(port), MIST_API_PORT: String(apiPort), MIST_PUBLIC_URL: origin, MIST_PROFILE: 'public' };
delete env.MIST_URL;
const mist = async (...args) => (await promisify(execFile)(process.execPath, ['bin/mist.mjs', ...args], { env, encoding: 'utf8' })).stdout;
let host, browser;

before(async () => {
  host = spawn(process.execPath, ['bin/mist.mjs', 'serve'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => host.stdout.once('data', r));
  await mist('wisp', 'demo');
  browser = await chromium.launch({ args: ['--disable-gpu'] });
});
after(async () => {
  await browser?.close();
  if (host.exitCode === null) { const gone = new Promise((r) => host.once('exit', r)); host.kill(); await gone; }
  rmSync(stateDir, { recursive: true, force: true });
});

test('each path names the release line that is installed', () => {
  const lines = new Set(LIB_PATHS.map((p) => p.split('/')[0]));
  assert.deepEqual([...lines].sort(), ['katex@0.19', 'marked@15', 'post-html@1']);
  for (const line of ['katex@0.19', 'marked@15']) {
    const [name, wanted] = line.split('@');
    const { version } = JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8'));
    assert.ok(version.startsWith(`${wanted}.`), `${line} serves ${version}`);
  }
});

test('every listed file answers with its type; an unchanged one is not sent again', async () => {
  const types = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', woff2: 'font/woff2' };
  for (const path of LIB_PATHS) {
    const res = await fetch(`${origin}/_/lib/${path}`);
    assert.equal(res.status, 200, path);
    assert.ok(res.headers.get('content-type').startsWith(types[path.split('.').pop()]), path);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((await res.arrayBuffer()).byteLength > 1000, path);
    const again = await fetch(`${origin}/_/lib/${path}`, { headers: { 'if-none-match': res.headers.get('etag') } });
    assert.equal(again.status, 304, path);
  }
});

test('nothing else in the installed packages is reachable', async () => {
  for (const path of ['', 'marked@15', 'marked@15/', 'marked@15/package.json', 'marked@15/../../package.json', 'marked@15/%2e%2e/%2e%2e/package.json',
    'marked@15%2fmarked.esm.js/x', 'marked@14/marked.esm.js', 'katex@0.19/fonts', 'katex@0.19/katex.js', 'constructor', '__proto__', 'ws/index.js']) {
    assert.equal((await fetch(`${origin}/_/lib/${path}`)).status, 404, path);
  }
  assert.equal((await fetch(`${origin}/_/lib/marked@15/marked.esm.js`, { method: 'POST' })).status, 404);
});

test('a module uses them under the strict policy, and the page asks no other server for anything', async () => {
  const context = await browser.newContext();
  const outside = [];
  await context.route((url) => url.origin !== origin && url.protocol.startsWith('http'), (route) => { outside.push(route.request().url()); return route.abort(); });
  const page = await context.newPage();
  await page.addInitScript(() => {
    globalThis.violations = [];
    document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await page.goto((await mist('invite', 'demo', '--name', 'Alice')).trim());
  await page.click('button');
  const file = join(stateDir, 'board.mjs');
  writeFileSync(file, `
    const lib = location.origin + '/_/lib';
    const [{ marked }, { default: katex }] = await Promise.all([import(lib + '/marked@15/marked.esm.js'), import(lib + '/katex@0.19/katex.mjs')]);
    export default async function mount() {
      const css = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: lib + '/katex@0.19/katex.min.css' });
      const styled = new Promise((resolve, reject) => { css.onload = resolve; css.onerror = reject; });
      document.head.append(css);
      const el = document.createElement('div');
      el.innerHTML = marked.parse('**bold**') + katex.renderToString('\\\\int_0^1 x^2', { displayMode: true });
      document.body.append(el);
      await styled;
      await document.fonts.ready;
      el.id = 'ready';
    }`);
  await page.waitForFunction(() => document.querySelector('script[src="/_/boot.js"]'));
  await mist('push', 'demo', 'all', 'board', file);
  await page.waitForSelector('#ready', { timeout: 10000 });
  const seen = await page.evaluate(() => ({
    bold: document.querySelector('#ready strong')?.textContent,
    display: getComputedStyle(document.querySelector('.katex-display')).textAlign,
    fonts: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replaceAll('"', '')),
    violations,
  }));
  assert.equal(seen.bold, 'bold');
  assert.equal(seen.display, 'center', 'the stylesheet applies');
  assert.ok(seen.fonts.includes('KaTeX_Main') && seen.fonts.includes('KaTeX_Math'), `fonts: ${seen.fonts}`);
  assert.deepEqual(seen.violations, []);
  assert.deepEqual(outside, []);
  await context.close();
});

// A core, an edge, and in front of the edge a line that can be cut in every way a line can:
// for the tests of the stand-in.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (what, fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try { v = await fn(); } catch (err) { if (Date.now() > end) throw err; }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(60);
  }
};
const run = promisify(execFile);
const launch = async (args, env) => {
  const p = spawn(process.execPath, ['bin/mist.mjs', ...args], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => p.stdout.once('data', r));
  return p;
};
const end = async (p, signal = 'SIGTERM') => { if (p && p.exitCode === null && p.signalCode === null) { const s = new Promise((r) => p.once('exit', r)); p.kill(signal); await s; } };

export async function setup(ports, { edgeEnv = {} } = {}) {
  const coreDir = mkdtempSync(join(tmpdir(), 'mist-score-'));
  const edgeDir = mkdtempSync(join(tmpdir(), 'mist-sedge-'));
  const origin = `http://127.0.0.1:${ports}`;
  const coreEnv = { ...process.env, MIST_STATE: coreDir, MIST_PORT: String(ports + 1), MIST_URL: `http://127.0.0.1:${ports + 1}` };
  const t = {
    origin, coreDir, coreEnv, mode: 'pass', asked: [],
    mist: async (...args) => (await run(process.execPath, ['bin/mist.mjs', ...args], { env: coreEnv, encoding: 'utf8', maxBuffer: 64e6 })).stdout.trim(),
    events: async (type) => JSON.parse(await t.mist('events', 'fam', '--since', '0', '--json')).filter((e) => !type || e.type === type),
    overview: async () => JSON.parse(await t.mist('wisps')).find((w) => w.id === 'fam'),
    linked: () => until('the link', async () => (await t.overview()).edge?.connected),
    startCore: async () => { t.core = await launch(['serve'], coreEnv); },
    stopCore: (signal) => end(t.core, signal),
    startEdge: async (extra = {}) => {
      t.edge = await launch(['edge'], { ...process.env, MIST_STATE: edgeDir, MIST_PORT: String(ports + 2), MIST_LINK_PORT: String(ports + 3), MIST_PUBLIC_URL: origin, MIST_EDGE_WISP: 'fam', MIST_CORE_KEY: t.coreKey, ...edgeEnv, ...extra });
    },
    stopEdge: (signal) => end(t.edge, signal),
    // 'pass'; 'dead': nobody there; 'hang': no answer ever; { status, headers }: something in between answers.
    line(mode) {
      t.mode = mode;
      for (const s of socks) s.destroy();
    },
    data: (name) => { const f = join(coreDir, 'wisps/fam/data', name); return existsSync(f) ? readFileSync(f, 'utf8') : null; },
    pushCode: async (target, name, code, ...more) => { const f = join(coreDir, `push-${name}.mjs`); writeFileSync(f, code); return JSON.parse(await t.mist('push', 'fam', target, name, f, ...more)); },
    invite: (name, ...more) => t.mist('invite', 'fam', '--name', name, ...more),
    async close() {
      server.close();
      for (const s of socks) s.destroy();
      await end(t.edge);
      await end(t.core);
      for (const d of [coreDir, edgeDir]) rmSync(d, { recursive: true, force: true });
    },
  };
  const socks = new Set();
  const server = net.createServer((a) => {
    socks.add(a);
    a.on('error', () => {});
    a.on('close', () => socks.delete(a));
    if (t.mode === 'dead') return a.destroy();
    if (t.mode === 'hang') return;
    if (typeof t.mode === 'object') {
      const { status, headers = {} } = t.mode;
      a.once('data', () => a.end(`HTTP/1.1 ${status} X\r\ncontent-type: text/html\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}content-length: 7\r\nconnection: close\r\n\r\nbetween`));
      return;
    }
    const b = net.connect(ports + 2, '127.0.0.1');
    socks.add(b);
    b.on('error', () => a.destroy());
    b.on('close', () => { socks.delete(b); a.destroy(); });
    a.on('close', () => b.destroy());
    a.on('data', (d) => { const m = /^[A-Z]+ (\S+) HTTP/.exec(d.subarray(0, 3000).toString('latin1')); if (m) t.asked.push(m[1]); });
    a.pipe(b);
    b.pipe(a);
  });
  await new Promise((r) => server.listen(ports, '127.0.0.1', r));
  await t.startCore();
  t.coreKey = await t.mist('core-key');
  await t.startEdge();
  const edgeKey = (await run(process.execPath, ['bin/mist.mjs', 'edge-key'], { env: { ...process.env, MIST_STATE: edgeDir }, encoding: 'utf8' })).stdout.trim();
  await t.mist('wisp', 'fam');
  await t.mist('link', 'fam', `ws://127.0.0.1:${ports + 3}/link`, '--key', edgeKey, '--public-url', origin);
  await t.linked();
  return t;
}

// Playwright's WebKit crashes a page that asks for its push subscription, as the wrapper does
// with every welcome (Safari itself does not). So there the pages have no push.
export async function launch_(type) {
  const browser = await type.launch(type.name() === 'chromium' ? { args: ['--disable-gpu'] } : {});
  const make = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const context = await make(options);
    if (type.name() === 'webkit') await context.addInitScript(() => { delete window.PushManager; });
    return context;
  };
  return browser;
}

export const inCorner = (page, what) => page.evaluate((w) => document.querySelector('mist-chrome').shadowRoot.querySelector(w).textContent, what);

export async function join_(t, page, name, ...more) {
  const url = await t.invite(name, ...more);
  await page.goto(url);
  await page.getByRole('button', { name: 'Join' }).click();
  await page.waitForURL(`${t.origin}/w/fam/`);
}

// The offline chat of the examples, as an agent would install it.
export async function chat(t) {
  writeFileSync(join(t.coreDir, 'wisps/fam/data/board.mjs'), readFileSync('examples/offline-chat/board.mjs'));
  await t.pushCode('backbone', 'chat', readFileSync('examples/offline-chat/backbone.mjs', 'utf8'));
  await t.pushCode('stand-in', 'chat', readFileSync('examples/offline-chat/stand-in.mjs', 'utf8'));
}

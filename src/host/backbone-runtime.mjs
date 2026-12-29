// The backbone's wrapper, run in a worker thread per wisp. Framework code: it loads the
// agent's backbone modules and reports errors straight to the host over its own channel,
// never through agent code. It keeps no application state; ctx.dir is a directory the
// modules may persist into.
import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createErrorReporter, describeError } from '../shared/errors.mjs';

const { wisp, codeDir, dataDir } = workerData;
const post = (m) => parentPort.postMessage(m);
const modules = new Map();
const handlers = { message: new Set(), join: new Set(), leave: new Set() };
let endpoints = workerData.endpoints;
const failed = new Set(); // modules whose latest version did not load or mount
let { emptied } = workerData; // the last module was taken away: probably its next version is on its way
let early = []; // what arrives before the modules are up
let loadQueue = Promise.resolve();
const pushWaits = new Map();
let pushSeq = 0;
const pushTo = (target, message) => new Promise((resolve) => {
  const id = ++pushSeq;
  pushWaits.set(id, resolve);
  post({ t: 'pushTo', id, target: String(target), message });
});
const AsyncFunction = (async () => {}).constructor;

const report = createErrorReporter((e) => post({ t: 'error', ...e }));

function reportError(err, extra = {}) {
  const info = describeError(err);
  info.stack = info.stack.split(pathToFileURL(codeDir).href + '/').join('mist:').split(codeDir + '/').join('mist:');
  info.stack = info.stack.replace(/mist:([^/\s)]+)\/(\d+)\.mjs/g, 'mist:$1@$2');
  const m = /mist:([^@\s)]+)@(\d+)/.exec(info.stack);
  const where = m ? { module: m[1], version: Number(m[2]) } : {};
  const frame = info.stack.split('\n').find((l) => l.includes('mist:'))?.trim() ?? '';
  report({ source: 'backbone', ...where, ...defined(extra), ...info, frame });
}

process.on('uncaughtException', (err) => reportError(err, { phase: 'uncaught' }));
process.on('unhandledRejection', (err) => reportError(err, { phase: 'unhandledrejection' }));

setInterval(() => post({ t: 'hb' }), 1000);

// How long a handler may take before a message counts as taken all the same. Settable for tests.
const HANDLER_MS = Number(process.env.MIST_HANDLER_MS ?? 20000);

function call(kind, ...args) {
  const running = [];
  for (const h of [...handlers[kind]]) {
    try {
      const r = h.fn(...args);
      if (r && typeof r.then === 'function') {
        running.push(r.then(() => {}, (err) => reportError(err, { module: h.inst.name, version: h.inst.version, phase: kind })));
      }
    } catch (err) {
      reportError(err, { module: h.inst.name, version: h.inst.version, phase: kind });
    }
  }
  return running;
}

// A message the edge still holds is deleted there once this says it was taken: after the
// handlers have run, also what they await. One that throws has taken it too (the error wakes
// the agent), or a single bad message would stop all others. A backbone with a module that
// failed takes nothing: the message might have been meant for just that one. Nor does one whose
// last module was taken away, until there is one again.
async function takeHeld(msg) {
  if (failed.size || emptied) return post({ t: 'took', ack: msg.ack, refused: true });
  if (handlers.message.size === 0) post({ t: 'forward', ack: msg.ack, from: msg.from, data: msg.data });
  const slow = await finished(call('message', msg.data, msg.from));
  post({ t: 'took', ack: msg.ack, ...(slow ? { slow: true } : {}) });
}

// Resolves when the handlers are through, or to true if they take too long.
async function finished(running) {
  if (!running.length) return false;
  let timer;
  const limit = new Promise((r) => { timer = setTimeout(r, HANDLER_MS, true); });
  const slow = await Promise.race([Promise.all(running).then(() => false), limit]);
  clearTimeout(timer);
  return slow;
}

// A new tab counts as set up once the handlers are through, what they await included. Not by a
// backbone with a broken module: just that one may be the one that fills the tabs.
async function joined(endpoint) {
  const whole = !failed.size && !emptied;
  if (handlers.join.size === 0 && endpoint.isNew) post({ t: 'forward-join', endpoint });
  await finished(call('join', endpoint));
  if (whole && endpoint.isNew) post({ t: 'joined', endpoint: endpoint.id });
}

const WAITS = new Set(['msg', 'join', 'leave']);
parentPort.on('message', (msg) => {
  if (early && WAITS.has(msg.t)) early.push(msg);
  else handle(msg);
});

function handle(msg) {
  switch (msg.t) {
    case 'load': enqueue(() => install(msg.name, msg.version)); break;
    case 'remove': enqueue(() => { remove(msg.name); post({ t: 'removed' }); }); break;
    case 'endpoints': endpoints = msg.endpoints; break;
    case 'msg':
      if (msg.ack) { takeHeld(msg); break; }
      if (handlers.message.size === 0) post({ t: 'forward', from: msg.from, data: msg.data });
      else call('message', msg.data, msg.from);
      break;
    case 'join': joined(msg.endpoint); break;
    case 'leave': call('leave', msg.endpoint); break;
    case 'eval': runEval(msg); break;
    case 'pushTo.result': pushWaits.get(msg.id)?.(msg.result); pushWaits.delete(msg.id); break;
  }
}

function enqueue(fn) {
  loadQueue = loadQueue.then(fn).catch((err) => reportError(err, { phase: 'framework' }));
  return loadQueue;
}

async function install(name, version) {
  let mod;
  try {
    mod = await import(pathToFileURL(join(codeDir, name, `${version}.mjs`)).href);
  } catch (err) {
    if (!modules.has(name)) failed.add(name); // else the version before runs on
    reportError(err, { module: name, version, phase: 'import' });
    post({ t: 'module.status', name, version, ok: false, phase: 'import', running: modules.get(name)?.version ?? null });
    return;
  }
  const prev = modules.get(name);
  const handoff = prev ? teardown(prev, 'swap') : undefined;
  const inst = { name, version, cleanups: [], main: null };
  modules.set(name, inst);
  const mount = typeof mod.default === 'function' ? mod.default : mod.mount;
  try {
    const cleanup = await mount?.(makeCtx(inst, handoff, prev?.version ?? null));
    if (typeof cleanup === 'function') inst.main = cleanup;
    failed.delete(name);
    emptied = false;
    post({ t: 'module.status', name, version, ok: true });
  } catch (err) {
    failed.add(name);
    reportError(err, { module: name, version, phase: 'mount' });
    post({ t: 'module.status', name, version, ok: false, phase: 'mount', running: null });
  }
}

function remove(name) {
  failed.delete(name); // also one that never loaded
  const inst = modules.get(name);
  if (inst) teardown(inst, 'remove');
  modules.delete(name);
  emptied = modules.size === 0;
}

// why is 'swap' or 'remove'. Returns what the module's own cleanup returned: on a swap,
// the handoff to its next version.
function teardown(inst, why) {
  let handoff;
  if (inst.main) {
    try { handoff = inst.main(why); } catch (err) { reportError(err, { module: inst.name, version: inst.version, phase: 'unmount' }); }
    inst.main = null;
  }
  for (const fn of inst.cleanups.splice(0).reverse()) {
    try { fn(); } catch (err) { reportError(err, { module: inst.name, version: inst.version, phase: 'unmount' }); }
  }
  return handoff;
}

function makeCtx(inst, handoff, previous) {
  const on = (kind) => (fn) => {
    const h = { fn, inst };
    handlers[kind].add(h);
    const off = () => handlers[kind].delete(h);
    inst.cleanups.push(off);
    return off;
  };
  return {
    wisp,
    dir: dataDir,
    handoff,
    module: { name: inst.name, version: inst.version, previous },
    endpoints: () => endpoints,
    onMessage: on('message'),
    onJoin: on('join'),
    onLeave: on('leave'),
    send: (endpoint, data, to) => post({ t: 'send', endpoint, data, to }),
    broadcast: (data, to) => post({ t: 'broadcast', data, to }),
    push: (endpoint, name, code) => post({ t: 'push', endpoint, name, code, by: inst.name }),
    code: (name, version) => readFileSync(join(codeDir, '..', 'endpoint', name, `${version}.mjs`), 'utf8'),
    notify: (title, data) => post({ t: 'notify', title: String(title), data, module: inst.name }),
    pushTo,
    cleanup: (fn) => { inst.cleanups.push(fn); },
  };
}

async function runEval({ id, code }) {
  try {
    const value = await new AsyncFunction('ctx', code)({ wisp, dir: dataDir, modules, endpoints, handlers, pushTo });
    post({ t: 'eval.result', id, ok: true, value: toWire(value) });
  } catch (err) {
    post({ t: 'eval.result', id, ok: false, error: describeError(err) });
  }
}

function toWire(v) {
  if (v === undefined) return null;
  try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
}

function defined(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

for (const m of workerData.modules) enqueue(() => install(m.name, m.version));
enqueue(() => {
  const waiting = early;
  early = null;
  for (const msg of waiting) handle(msg);
});

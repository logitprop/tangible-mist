// The endpoint wrapper. It is framework code: the agent swaps modules through it and
// cannot swap it. It connects to the host, loads the modules it is sent, keeps the
// endpoint's state, and reports every error straight to the host.
import { createStore } from '/_/store.mjs';
import { createErrorReporter, describeError } from '/_/errors.mjs';

const hub = decodeURIComponent(location.pathname.split('/')[2]);
const endpointKey = `mdui:endpoint:${hub}`;
const app = document.getElementById('app');
const modules = new Map();
const urlToModule = new Map();
const handlers = new Set();
const outbox = [];
const AsyncFunction = (async () => {}).constructor;

let ws = null;
let endpoint = sessionStorage.getItem(endpointKey);
let identity = null;
let welcomed = false;
let retryMs = 500;
let loadQueue = Promise.resolve();
let stateTimer = null;

const chrome = makeChrome();

const store = createStore({}, {
  onChange: () => {
    clearTimeout(stateTimer);
    stateTimer = setTimeout(() => send({ t: 'state', state: store.snapshot() }), 150);
  },
  onWatcherError: (err, inst) => reportError(err, { module: inst?.name, version: inst?.version, phase: 'watch' }),
});

const report = createErrorReporter((e) => send({ t: 'error', ...e }));

function reportError(err, extra = {}) {
  const info = describeError(err);
  info.stack = readableStack(info.stack);
  const where = attribute(info.stack);
  report({ source: 'endpoint', ...where, ...defined(extra), ...info, frame: firstFrame(info.stack) });
}

addEventListener('error', (ev) => reportError(ev.error ?? ev.message, { phase: 'uncaught' }));
addEventListener('unhandledrejection', (ev) => reportError(ev.reason, { phase: 'unhandledrejection' }));

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN && welcomed) ws.send(JSON.stringify(msg));
  else if (outbox.length < 500) outbox.push(msg);
}

function connect() {
  const url = new URL(`/h/${encodeURIComponent(hub)}/ws`, location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  chrome.status('connecting');
  ws = new WebSocket(url);
  ws.onopen = () => {
    ws.send(JSON.stringify({ t: 'hello', endpoint, caps: caps(), state: welcomed ? store.snapshot() : null }));
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (err) { reportError(err, { phase: 'framework' }); return; }
    handle(msg);
  };
  ws.onclose = (ev) => {
    chrome.status('disconnected', ev.reason);
    if (ev.code === 4403) return;
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 10000);
  };
}

function handle(msg) {
  switch (msg.t) {
    case 'welcome': {
      const fresh = !welcomed;
      endpoint = msg.endpoint;
      identity = msg.identity;
      sessionStorage.setItem(endpointKey, endpoint);
      if (fresh) store.set([], msg.state ?? {});
      welcomed = true;
      retryMs = 500;
      chrome.status('connected', `endpoint ${endpoint}`);
      for (const m of outbox.splice(0)) send(m);
      enqueue(async () => {
        for (const name of [...modules.keys()]) {
          if (!msg.modules.some((m) => m.name === name)) remove(name);
        }
        for (const m of msg.modules) {
          if (modules.get(m.name)?.version !== m.version) await install(m.name, m.version, m.code);
        }
      });
      break;
    }
    case 'push': enqueue(() => install(msg.name, msg.version, msg.code)); break;
    case 'remove': enqueue(() => remove(msg.name)); break;
    case 'state.set': store.set(msg.path, msg.value); break;
    case 'msg':
      for (const h of [...handlers]) {
        if (msg.to && msg.to !== h.inst.name) continue;
        try { h.fn(msg.data); } catch (err) { reportError(err, { module: h.inst.name, version: h.inst.version, phase: 'message' }); }
      }
      break;
    case 'eval': runEval(msg); break;
    case 'reload': location.reload(); break;
    default: reportError(new Error(`unknown message type ${msg.t}`), { phase: 'framework' });
  }
}

function enqueue(fn) {
  loadQueue = loadQueue.then(fn).catch((err) => reportError(err, { phase: 'framework' }));
  return loadQueue;
}

async function install(name, version, code) {
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  urlToModule.set(url, { module: name, version });
  let mod;
  try {
    mod = await import(url);
  } catch (err) {
    reportError(err, { module: name, version, phase: 'import' });
    const prev = modules.get(name);
    send({ t: 'module.status', name, version, ok: false, phase: 'import', running: prev?.version ?? null });
    if (!prev) {
      const root = newRoot(name);
      app.append(root);
      modules.set(name, { name, version: null, root, cleanups: [] });
      showFailure(root, `${name}@${version}`, err);
    }
    chrome.empty(modules.size === 0);
    return;
  }
  const prev = modules.get(name);
  const root = newRoot(name);
  if (prev) {
    teardown(prev);
    prev.root.replaceWith(root);
  } else {
    app.append(root);
  }
  const inst = { name, version, root, cleanups: [] };
  modules.set(name, inst);
  chrome.empty(false);
  const mount = typeof mod.default === 'function' ? mod.default : mod.mount;
  try {
    const cleanup = await mount?.(makeCtx(inst));
    if (typeof cleanup === 'function') inst.cleanups.push(cleanup);
    send({ t: 'module.status', name, version, ok: true });
  } catch (err) {
    reportError(err, { module: name, version, phase: 'mount' });
    showFailure(root, `${name}@${version}`, err);
    send({ t: 'module.status', name, version, ok: false, phase: 'mount', running: null });
  }
}

function remove(name) {
  const inst = modules.get(name);
  if (!inst) return;
  teardown(inst);
  inst.root.remove();
  modules.delete(name);
  chrome.empty(modules.size === 0);
}

function teardown(inst) {
  for (const fn of inst.cleanups.splice(0).reverse()) {
    try { fn(); } catch (err) { reportError(err, { module: inst.name, version: inst.version, phase: 'unmount' }); }
  }
}

function newRoot(name) {
  const root = document.createElement('div');
  root.dataset.module = name;
  return root;
}

function makeCtx(inst) {
  return {
    root: inst.root,
    state: store.state,
    module: { name: inst.name, version: inst.version },
    endpoint: { id: endpoint, identity, caps: caps() },
    send: (data) => send({ t: 'msg', module: inst.name, data }),
    on(fn) {
      const h = { fn, inst };
      handlers.add(h);
      const off = () => handlers.delete(h);
      inst.cleanups.push(off);
      return off;
    },
    watch(fn) {
      const off = store.watch(fn, inst);
      inst.cleanups.push(off);
      return off;
    },
    listen(target, type, fn, opts) {
      target.addEventListener(type, fn, opts);
      const off = () => target.removeEventListener(type, fn, opts);
      inst.cleanups.push(off);
      return off;
    },
    cleanup: (fn) => { inst.cleanups.push(fn); },
  };
}

async function runEval({ id, code }) {
  try {
    const value = await new AsyncFunction('ctx', code)({
      state: store.state, store, modules, endpoint, identity, document, app,
    });
    send({ t: 'eval.result', id, ok: true, value: toWire(value) });
  } catch (err) {
    const info = describeError(err);
    info.stack = readableStack(info.stack);
    send({ t: 'eval.result', id, ok: false, error: info });
  }
}

function toWire(v) {
  if (v instanceof Element) return v.outerHTML.slice(0, 50000);
  if (v === undefined) return null;
  try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
}

function caps() {
  return {
    viewport: { w: innerWidth, h: innerHeight },
    screen: { w: screen.width, h: screen.height },
    dpr: devicePixelRatio,
    touch: navigator.maxTouchPoints > 0,
    pointer: matchMedia('(pointer: fine)').matches ? 'fine' : 'coarse',
    lang: navigator.language,
    midi: typeof navigator.requestMIDIAccess === 'function',
    secure: isSecureContext,
  };
}

// Stacks name modules by blob URL; rewrite them as mdui:<name>@<version> so they read.
function readableStack(stack) {
  let out = stack;
  for (const [url, m] of urlToModule) {
    if (out.includes(url)) out = out.split(url).join(`mdui:${m.module}@${m.version}`);
  }
  return out;
}

function attribute(stack) {
  const m = /mdui:([^@\s)]+)@(\d+)/.exec(stack);
  return m ? { module: m[1], version: Number(m[2]) } : {};
}

function firstFrame(stack) {
  return stack.split('\n').find((l) => /mdui:|\bat\b|@/.test(l) && !/^\w*Error\b/.test(l))?.trim() ?? '';
}

function defined(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

function showFailure(root, label, err) {
  const box = document.createElement('div');
  box.style.cssText = 'font:12px/1.4 ui-monospace,monospace;color:#b3261e;border:1px dashed #b3261e;padding:6px 8px;margin:4px;border-radius:4px;white-space:pre-wrap';
  box.textContent = `${label} failed: ${describeError(err).message}`;
  root.replaceChildren(box);
}

function makeChrome() {
  const host = document.createElement('mdui-chrome');
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>
    .dot{position:fixed;right:8px;bottom:8px;width:9px;height:9px;border-radius:50%;background:#aaa;z-index:2147483647;opacity:.8}
    .dot.connected{background:#34a853}.dot.connecting{background:#f9ab00}.dot.disconnected{background:#999}
    .empty{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;
      font:13px -apple-system,system-ui,sans-serif;color:#999}
  </style><div class="empty">empty endpoint · waiting for code</div><div class="dot" title="connecting"></div>`;
  document.documentElement.append(host);
  const dot = shadow.querySelector('.dot');
  const empty = shadow.querySelector('.empty');
  return {
    status(s, detail = '') { dot.className = `dot ${s}`; dot.title = detail ? `${s} · ${detail}` : s; },
    empty(on) { empty.style.display = on ? 'flex' : 'none'; },
  };
}

setInterval(() => {
  if (ws?.readyState === WebSocket.OPEN && welcomed) ws.send('{"t":"hb"}');
}, 2000);

connect();

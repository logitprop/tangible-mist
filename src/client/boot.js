// The tab wrapper. It is framework code: the agent swaps modules through it and cannot
// swap it. It connects to the host, loads the modules it is sent, reports every error
// straight to the host, and runs the agent's eval. It owns no application state and no
// DOM of the modules': they decide what they keep, where they draw, and what a swap does
// to it.
//
// Messages and code may pass through a stand-in on their way (standin.mjs, docs/stand-in.md);
// its replacement, errors, eval and heartbeats never do.
import { createErrorReporter, describeError } from '/_/errors.mjs';
import { createStandIn } from '/_/standin.mjs';

const wisp = decodeURIComponent(location.pathname.split('/')[2]);
const endpointKey = `mist:endpoint:${wisp}`;
const modules = new Map();
const urlToModule = new Map();
const handlers = new Set();
const connectHandlers = new Set();
const outbox = [];
const AsyncFunction = (async () => {}).constructor;

let ws = null;
let endpoint = sessionStorage.getItem(endpointKey);
let identity = null;
let welcomed = false;
let retryMs = 500;
let loadQueue = Promise.resolve();
let pageGoing = false;
let over = false; // signed out: this page stays closed
let away = false; // connected to an edge whose core is away
let hostModules = []; // what the host wants this tab to run
const said = (name) => document.querySelector(`meta[name="mist-${name}"]`)?.content ?? null;
const closing = () => pageGoing || document.visibilityState === 'hidden';
// The browser had the code but could not fetch it (Chromium, Firefox and WebKit wordings),
// as opposed to a module that is broken or throws while it loads.
const fetchFailed = (err) => err instanceof TypeError && /dynamically imported module|Importing a module script failed/.test(String(err?.message));

// PUSH. The service worker is registered at load, so that enable() can subscribe as the
// very first thing in a tap: iOS only allows it in direct response to a user gesture.
const pushScope = `/w/${encodeURIComponent(wisp)}/`;
const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined';
let pushKey = null;
let pushReg = null;
// With a stand-in it also opens the page without a network (?keep), so it is there without push.
async function registerWorker() {
  const reg = await navigator.serviceWorker.register(`${pushScope}sw.js${standIn.keeps ? '?keep' : ''}`, { scope: pushScope, updateViaCache: 'none' });
  if (pushSupported) pushReg = reg;
  return reg;
}
const keyBytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const push = {
  supported: pushSupported,
  async state() {
    if (!pushSupported) return 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    const sub = await pushReg?.pushManager.getSubscription();
    return sub ? 'on' : 'off';
  },
  async enable() {
    if (!pushSupported) throw new Error('push is not available here (on an iPhone: add the wisp to the Home Screen and open it from there)');
    if (!pushKey) throw new Error('push is not set up on this host');
    const reg = pushReg ?? await registerWorker();
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(pushKey) });
    send({ t: 'push.subscribe', subscription: sub.toJSON() });
    return 'on';
  },
  async disable() {
    const sub = await pushReg?.pushManager.getSubscription();
    if (sub) {
      send({ t: 'push.unsubscribe', endpoint: sub.endpoint });
      await sub.unsubscribe();
    }
    return 'off';
  },
};

const chrome = makeChrome();
const report = createErrorReporter((e) => send({ t: 'error', ...e }));

const standIn = createStandIn({
  wisp,
  signin: said('signin'),
  epoch: said('epoch') ?? '0',
  own: said('origin') === 'own',
  report: (err, extra) => reportError(err, extra),
  load: importCode,
  run: (list) => enqueue(() => apply(list, { copy: true })),
  deliver,
  send,
  sendNow: (msg) => { if (ws?.readyState === WebSocket.OPEN && (welcomed || away)) ws.send(JSON.stringify(msg)); },
  endpoint: { get id() { return endpoint; }, get identity() { return who(); }, get caps() { return caps(); } },
  push,
  onShare,
  offerShares,
  show: (text) => chrome.copy(text),
  note: (text) => chrome.failure('', text),
  goodbye: (text) => { document.body.replaceChildren(); chrome.goodbye(text); },
  stop() {
    over = true;
    ws?.close();
    for (const name of [...modules.keys()]) remove(name);
  },
  keepsChanged() { if ('serviceWorker' in navigator) registerWorker().catch((err) => reportError(err, { phase: 'service worker' })); },
  async unregister() {
    const reg = await navigator.serviceWorker?.getRegistration(pushScope);
    if (pushSupported) await (await reg?.pushManager.getSubscription())?.unsubscribe().catch(() => {});
    await reg?.unregister();
  },
});
const who = () => identity ?? standIn.identity;
if (pushSupported || ('serviceWorker' in navigator && standIn.keeps)) registerWorker().catch((err) => reportError(err, { phase: 'push' }));

function reportError(err, extra = {}) {
  const info = describeError(err);
  info.stack = readableStack(info.stack);
  const where = attribute(info.stack);
  report({ source: 'endpoint', ...where, ...defined(extra), ...info, frame: firstFrame(info.stack) });
}

addEventListener('error', (ev) => reportError(ev.error ?? ev.message, { phase: 'uncaught' }));
addEventListener('unhandledrejection', (ev) => reportError(ev.reason, { phase: 'unhandledrejection' }));

// Code from another site runs, and the host hears of it: once per page for each module and
// site. The browser does not say which script asked. While a module loads or mounts it is
// taken to be that one; later only the site is known.
let loading = null;
const outside = new Set();
addEventListener('securitypolicyviolation', (ev) => {
  if (ev.disposition !== 'report' || !/^https?:/.test(ev.blockedURI)) return;
  const key = `${loading?.module ?? ''} ${new URL(ev.blockedURI).origin}`;
  if (outside.has(key)) return;
  outside.add(key);
  send({ t: 'outside', module: loading?.module, version: loading?.version, url: ev.blockedURI });
});

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN && welcomed) ws.send(JSON.stringify(msg));
  else if (outbox.length < 500) outbox.push(msg);
}

// What another app shared through the system's share sheet: laid down by the service worker, and
// given to every module that asks for it until one says done(), also after a reload, for a day.
const shareHandlers = new Set();
function onShare(inst, fn) {
  const h = { fn, inst, had: new Set() };
  shareHandlers.add(h);
  const off = () => shareHandlers.delete(h);
  inst.cleanups.push(off);
  offerShares();
  return off;
}
async function offerShares() {
  let all;
  try { all = await standIn.shares(); } catch (err) { reportError(err, { phase: 'share' }); return; }
  for (const { id, at, title, text, url, files: kept } of all) {
    const files = kept.map((f) => new File([f.bytes], f.name, { type: f.type }));
    for (const h of [...shareHandlers]) {
      if (h.had.has(id)) continue;
      h.had.add(id);
      try { await h.fn({ id, at, title, text, url, files, done: () => standIn.shareDone(id) }); } catch (err) { reportError(err, { module: h.inst.name, version: h.inst.version, phase: 'share' }); }
    }
  }
}

// To the board's modules, from the backbone or from the stand-in.
function deliver(data, to) {
  for (const h of [...handlers]) {
    if (to && to !== h.inst.name) continue;
    try { h.fn(data); } catch (err) { reportError(err, { module: h.inst.name, version: h.inst.version, phase: 'message' }); }
  }
}

function connect() {
  if (over) return;
  let opened = false;
  const url = new URL(`/w/${encodeURIComponent(wisp)}/ws`, location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  chrome.status('connecting');
  ws = new WebSocket(url);
  ws.onopen = () => {
    opened = true;
    ws.send(JSON.stringify({ t: 'hello', endpoint, caps: caps(), hidden: document.hidden }));
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (err) { reportError(err, { phase: 'framework' }); return; }
    handle(msg);
  };
  ws.onclose = (ev) => {
    away = false;
    if (over) return;
    chrome.status('disconnected', ev.reason);
    standIn.connection('no');
    if (ev.code === 4403) { standIn.signedOut(); return; }
    if (!opened && standIn.keeps) askSignedIn();
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 10000);
  };
}

// A refused socket and no network look the same to a page. Before it deletes what is here, it
// has the server say so, with a header that no proxy or outage in between would send.
let asked = 0;
async function askSignedIn() {
  if (Date.now() - asked < 10000) return;
  asked = Date.now();
  try {
    const res = await fetch(`${pushScope}signed-in`, { cache: 'no-store' });
    if (res.headers.get('x-mist') === 'signed-out') await standIn.signedOut();
  } catch {}
}

// list: all that the host wants this tab to run. part: more is to come (see fresh).
function hostWants(list, change, { again = false, part = false, after = () => {} } = {}) {
  hostModules = list;
  if (!standIn.active) {
    enqueue(async () => { await change(); await after(); });
    return;
  }
  const kept = part ? [...modules.values()].filter((m) => m.copy && !list.some((x) => x.name === m.name)).map(({ name, version, code }) => ({ name, version, code })) : [];
  standIn.fromHost(list, kept, () => enqueue(() => apply(list, { again, part }))).then(() => enqueue(after), (err) => reportError(err, { phase: 'framework' }));
}

// A new tab that has opened from the copy goes on with it until the backbone has set the tab up
// (joined), and then runs exactly what it was given. So nothing old outlives a repair, and the
// page is not empty in between. If the backbone takes long, or is broken and the agent does it by
// hand, what has come by then is taken in already.
let fresh = false;
let partTimer = null;
const PART_MS = 2000;
function given(list, change) {
  if (!fresh) return hostWants(list, change);
  hostModules = list;
  partTimer ??= setTimeout(() => {
    partTimer = null;
    if (fresh) hostWants(hostModules, null, { part: true });
  }, PART_MS);
}
function setUp() {
  if (!fresh) return;
  fresh = false;
  clearTimeout(partTimer);
  partTimer = null;
  hostWants(hostModules, () => apply(hostModules), { again: true });
}

const broken = new Map(); // module -> the version that did not load

// again: also what did not load the last time.
async function apply(list, { copy = false, again = false, part = false } = {}) {
  for (const name of [...modules.keys()]) {
    if (!list.some((m) => m.name === name) && !(part && modules.get(name).copy)) remove(name);
  }
  for (const m of list) {
    const now = modules.get(m.name);
    if (now?.copy && now.code === m.code) {
      // It has been running since before the tab connected; only its number may be new.
      if (!copy) {
        Object.assign(now, { version: m.version, copy: false });
        send({ t: 'module.status', name: m.name, version: m.version, ok: true });
      }
    } else if (now?.copy || (now?.version !== m.version && (again || broken.get(m.name) !== m.version))) await install(m.name, m.version, m.code, { copy });
  }
}

function handle(msg) {
  switch (msg.t) {
    case 'welcome': {
      endpoint = msg.endpoint;
      identity = msg.identity;
      pushKey = msg.push?.key ?? null;
      sessionStorage.setItem(endpointKey, endpoint);
      // The host may have dropped or never stored this browser's subscription: say it again.
      pushReg?.pushManager.getSubscription().then((sub) => sub && send({ t: 'push.subscribe', subscription: sub.toJSON() })).catch(() => {});
      welcomed = true;
      away = false;
      retryMs = 500;
      chrome.away(null);
      chrome.status('connected', `endpoint ${endpoint}`);
      for (const m of outbox.splice(0)) send(m);
      standIn.told(msg.standin ?? null);
      standIn.connection('yes', identity);
      let before;
      enqueue(() => { before = new Set(modules.values()); });
      const after = async () => {
        // A module that ran through the gap missed what was sent meanwhile; it hears of the
        // reconnect. One installed just now loaded its state in mount.
        for (const h of [...connectHandlers]) {
          if (!before.has(h.inst) || modules.get(h.inst.name) !== h.inst) continue;
          try { await h.fn(); } catch (err) { reportError(err, { module: h.inst.name, version: h.inst.version, phase: 'connect' }); }
        }
      };
      clearTimeout(partTimer);
      partTimer = null;
      fresh = Boolean(msg.fresh) && standIn.active;
      if (fresh) {
        hostModules = [];
        enqueue(after);
        if (msg.modules.length) given(msg.modules);
      } else hostWants(msg.modules, () => apply(msg.modules, { again: true }), { again: true, after });
      break;
    }
    case 'push': {
      const { name, version, code } = msg;
      const at = hostModules.findIndex((m) => m.name === name);
      given(at < 0 ? [...hostModules, { name, version, code }] : hostModules.with(at, { name, version, code }), () => install(name, version, code));
      break;
    }
    case 'joined': setUp(); break;
    case 'remove': given(hostModules.filter((m) => m.name !== msg.name), () => remove(msg.name)); break;
    case 'msg':
      if (standIn.active) standIn.fromBackbone(msg.data, msg.to);
      else deliver(msg.data, msg.to);
      break;
    case 'standin':
      standIn.told(msg.standin ?? null);
      // One that comes to an open page is told at once what runs there.
      if (msg.standin && !fresh) hostWants(hostModules, () => {});
      break;
    case 'held': standIn.held(msg.id); break;
    case 'took': standIn.taken(msg.id); break;
    case 'eval': runEval(msg); break;
    case 'reload': location.reload(); break;
    // Behind an edge whose core is away: what this tab sends is kept until it is back.
    case 'away':
      away = true;
      chrome.away(String(msg.text ?? ''));
      chrome.status('away', 'waiting for the wisp to come back');
      // A page opened just now has not been welcomed by anyone; the edge takes its messages.
      if (!welcomed) for (const m of outbox.splice(0)) (m.t === 'msg' || m.t === 'error' ? ws.send(JSON.stringify(m)) : outbox.push(m));
      standIn.connection('away');
      break;
    default: reportError(new Error(`unknown message type ${msg.t}`), { phase: 'framework' });
  }
}

function enqueue(fn) {
  loadQueue = loadQueue.then(fn).catch((err) => reportError(err, { phase: 'framework' })).finally(() => { loading = null; });
  return loadQueue;
}

async function importCode(name, version, code) {
  const load = () => {
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    urlToModule.set(url, { module: name, version });
    return import(url);
  };
  try {
    return await load();
  } catch (err) {
    // A page that is being hidden or thrown away gets its fetches cancelled, a blob:
    // module's too; that says nothing about the module. A visible page tries once more.
    if (!fetchFailed(err) || closing()) throw err;
    await new Promise((r) => setTimeout(r, 250));
    return load();
  }
}

// copy: from what the stand-in kept, not from the host.
async function install(name, version, code, { copy = false } = {}) {
  loading = { module: name, version };
  let mod;
  try {
    mod = await importCode(name, version, code);
  } catch (err) {
    broken.set(name, version);
    reportError(err, { module: name, version, phase: fetchFailed(err) && closing() ? 'import (page closing)' : 'import' });
    const prev = modules.get(name);
    send({ t: 'module.status', name, version, ok: false, phase: 'import', running: prev?.version ?? null });
    chrome.failure(name, `${name}@${version} did not load: ${describeError(err).message}${prev ? ` (still running @${prev.version})` : ''}`);
    return;
  }
  const prev = modules.get(name);
  const handoff = prev ? teardown(prev, 'swap') : undefined;
  const inst = { name, version, code, copy, cleanups: [], main: null };
  modules.set(name, inst);
  chrome.empty(false);
  const mount = typeof mod.default === 'function' ? mod.default : mod.mount;
  try {
    const cleanup = await mount?.(makeCtx(inst, handoff, prev?.version ?? null));
    if (typeof cleanup === 'function') inst.main = cleanup;
    send({ t: 'module.status', name, version, ok: true });
    chrome.failure(name, null);
  } catch (err) {
    reportError(err, { module: name, version, phase: 'mount' });
    chrome.failure(name, `${name}@${version} failed to mount: ${describeError(err).message}`);
    send({ t: 'module.status', name, version, ok: false, phase: 'mount', running: null });
  }
}

function remove(name) {
  const inst = modules.get(name);
  if (!inst) return;
  teardown(inst, 'remove');
  modules.delete(name);
  chrome.failure(name, null);
  chrome.empty(modules.size === 0);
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
  return {
    handoff,
    module: { name: inst.name, version: inst.version, previous },
    endpoint: { get id() { return endpoint; }, get identity() { return who(); }, caps: caps() },
    push,
    send: (data) => (standIn.active ? standIn.fromBoard(data, inst.name) : send({ t: 'msg', module: inst.name, data })),
    on(fn) {
      const h = { fn, inst };
      handlers.add(h);
      const off = () => handlers.delete(h);
      inst.cleanups.push(off);
      return off;
    },
    // fn runs each time this tab is connected again while the module keeps running.
    onConnect(fn) {
      const h = { fn, inst };
      connectHandlers.add(h);
      const off = () => connectHandlers.delete(h);
      inst.cleanups.push(off);
      return off;
    },
    onShare: (fn) => onShare(inst, fn),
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
    const value = await new AsyncFunction('ctx', code)({ modules, endpoint, identity: who(), document, standin: standIn.ctx });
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
  const nav = performance.getEntriesByType?.('navigation')[0];
  return {
    // How this page came to be: opened, reloaded, back/forward, prerendered and then
    // shown, or thrown away by the browser and restored.
    opened: { type: nav?.type ?? null, prerendered: (nav?.activationStart ?? 0) > 0, discarded: Boolean(document.wasDiscarded) },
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

// Stacks name modules by blob URL; rewrite them as mist:<name>@<version> so they read.
function readableStack(stack) {
  let out = stack;
  for (const [url, m] of urlToModule) {
    if (out.includes(url)) out = out.split(url).join(`mist:${m.module}@${m.version}`);
  }
  return out;
}

function attribute(stack) {
  const m = /mist:([^@\s)]+)@(\d+)/.exec(stack);
  return m ? { module: m[1], version: Number(m[2]) } : {};
}

function firstFrame(stack) {
  return stack.split('\n').find((l) => /mist:|\bat\b|@/.test(l) && !/^\w*Error\b/.test(l))?.trim() ?? '';
}

function defined(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

function makeChrome() {
  const host = document.createElement('mist-chrome');
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>
    .dot{position:fixed;right:8px;bottom:8px;width:9px;height:9px;border-radius:50%;background:#aaa;z-index:2147483647;opacity:.8}
    .dot.connected{background:#34a853}.dot.connecting{background:#f9ab00}.dot.disconnected{background:#999}.dot.away{background:#9aa0a6}
    .away{position:fixed;left:50%;bottom:12px;transform:translateX(-50%);max-width:min(32rem,calc(100vw - 32px));z-index:2147483647;
      font:14px/1.4 -apple-system,system-ui,sans-serif;color:#3c4043;background:#fff8e1;border:1px solid #f0d58c;
      padding:8px 12px;border-radius:8px;box-shadow:0 1px 4px rgba(0,0,0,.12);white-space:pre-wrap}
    .away[hidden],.copy[hidden],.goodbye[hidden]{display:none}
    .copy{position:fixed;right:22px;bottom:5px;font:11px/1.4 -apple-system,system-ui,sans-serif;color:#5f6368;background:rgba(255,255,255,.85);
      padding:0 5px;border-radius:4px;z-index:2147483647;pointer-events:none}
    .away .copy{position:static;background:none;padding:0;margin-top:2px}
    .goodbye{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:2rem;z-index:2147483647;
      font:18px/1.5 -apple-system,system-ui,sans-serif;color:#202124;background:#fff;text-align:center}
    .empty{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;
      font:13px -apple-system,system-ui,sans-serif;color:#999}
    .failures{position:fixed;right:8px;bottom:24px;max-width:28rem;z-index:2147483647;display:flex;flex-direction:column;gap:4px}
    .failures div{font:12px/1.4 ui-monospace,monospace;color:#b3261e;background:#fff;border:1px dashed #b3261e;
      padding:5px 8px;border-radius:4px;white-space:pre-wrap;cursor:pointer}
  </style><div class="empty">empty endpoint · waiting for code</div><div class="failures"></div><div class="away" hidden><span></span></div><div class="copy" hidden></div>
  <div class="goodbye" hidden></div>
  <div class="dot" title="connecting"></div>`;
  document.documentElement.append(host);
  const dot = shadow.querySelector('.dot');
  const empty = shadow.querySelector('.empty');
  const failures = shadow.querySelector('.failures');
  const awayNote = shadow.querySelector('.away');
  const copyNote = shadow.querySelector('.copy');
  const goodbye = shadow.querySelector('.goodbye');
  const shown = new Map();
  return {
    copy(text) { copyNote.textContent = text ?? ''; copyNote.hidden = !text; },
    goodbye(text) { awayNote.hidden = true; empty.style.display = 'none'; goodbye.textContent = text; goodbye.hidden = false; },
    // On a phone both would lie on top of each other.
    away(text) { awayNote.firstChild.textContent = text ?? ''; awayNote.hidden = !text; (text ? awayNote : shadow).append(copyNote); },
    status(s, detail = '') { dot.className = `dot ${s}`; dot.title = detail ? `${s} · ${detail}` : s; },
    empty(on) { empty.style.display = on ? 'flex' : 'none'; },
    failure(name, text) {
      shown.get(name)?.remove();
      shown.delete(name);
      if (!text) return;
      const line = document.createElement('div');
      line.textContent = text;
      line.title = 'reported to the agent · click to hide';
      line.onclick = () => line.remove();
      failures.append(line);
      shown.set(name, line);
    },
  };
}

setInterval(() => {
  if (ws?.readyState === WebSocket.OPEN && welcomed) ws.send('{"t":"hb"}');
}, 2000);

// Browsers slow the timers of hidden tabs (to about once a minute after a while), so the
// heartbeat gaps of a hidden tab say nothing about whether it hangs. The host is told.
document.addEventListener('visibilitychange', () => send({ t: 'visibility', hidden: document.hidden }));
// Chrome may freeze a background page outright; it says so first.
document.addEventListener('freeze', () => send({ t: 'frozen', frozen: true }));
document.addEventListener('resume', () => send({ t: 'frozen', frozen: false }));
addEventListener('pagehide', () => { pageGoing = true; });

// In someone else's frame (an agent harness's pane), a link to another site would take the
// frame away from the wisp, and a link to an app (mailto:, someapp:) may simply be dropped:
// both ask for a window of their own instead, which the program around the frame can pass
// on. Modules that handle their links themselves have done so by the time the click reaches
// the document. What the page itself made or runs (blob:, data:, javascript:) stays its own.
if (window.top !== window) {
  document.addEventListener('click', (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const a = ev.target instanceof Element ? ev.target.closest('a[href]') : null;
    if (!a || (a.target && a.target !== '_self')) return;
    let url;
    try { url = new URL(a.href, location.href); } catch { return; }
    if (/^(blob|data|javascript|about):$/.test(url.protocol) || (/^https?:$/.test(url.protocol) && url.origin === location.origin)) return;
    ev.preventDefault();
    window.open(url.href, '_blank', 'noopener,noreferrer');
  });
}

// A page the browser prerendered (to open it faster, should the person go there) is not
// someone's tab yet: it joins only once it is shown.
// Where the service worker leads after taking a share (sw.js).
const how = new URLSearchParams(location.search).get('share');
if (how) {
  history.replaceState(history.state, '', pushScope);
  const german = /^de\b/i.test(navigator.language);
  const text = {
    large: german ? 'Zu groß zum Teilen: höchstens 20 MB.' : 'Too large to share: 20 MB at most.',
    failed: german ? 'Das Teilen hat nicht geklappt.' : 'Sharing did not work.',
    empty: german ? 'Da war nichts zum Teilen dabei.' : 'There was nothing in what was shared.',
  }[how];
  if (text) chrome.failure('', text);
}

const begin = async () => {
  try { await standIn.start(); } catch (err) { reportError(err, { phase: 'stand-in store' }); }
  connect();
};
if (document.prerendering) document.addEventListener('prerenderingchange', begin, { once: true });
else begin();

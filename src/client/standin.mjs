// The stand-in (docs/stand-in.md): a module the agent writes that stands between the board and
// the host on this device. This file is the little that is fixed around it: it starts the
// stand-in, hands it what passes, goes on without it when it fails, and looks after what lies
// on the device and when that is deleted. In a wisp without a stand-in nothing passes through
// here and nothing is kept.

const LIMIT_MS = 5000;
const DAY = 86400000;
const SEEN_MS = 60000;
const HUNG = 3;
// Messages that wait for the backbone: at once on their way, and how long until one without an
// answer goes out again.
const FLYING = 20;
const AGAIN_MS = 30000;
const HELD_AGAIN_MS = 15000;
const MOST = { bytes: 4 * 1024 * 1024, entries: 1000 };
const STORES = ['fixed', 'kept', 'out', 'shares']; // (the same in sw.js)

const german = /^de\b/i.test(navigator.language);
const messages = (n) => (german ? `${n} ${n === 1 ? 'Nachricht wurde' : 'Nachrichten wurden'}` : `${n} ${n === 1 ? 'message was' : 'messages were'}`);
export const signedOutText = (n) => (german
  ? `Du bist abgemeldet.${n ? ` ${messages(n)} nicht mehr gesendet.` : ''}`
  : `You are signed out.${n ? ` ${messages(n)} never sent.` : ''}`);
const droppedText = (n) => (german
  ? `${messages(n)} nicht gesendet und mit der alten Kopie auf diesem Gerät gelöscht.`
  : `${messages(n)} never sent, and went with the old copy on this device.`);
const copyText = (at) => {
  if (!at) return german ? 'keine Verbindung' : 'not connected';
  const old = Date.now() - at > 6 * DAY;
  const when = new Intl.DateTimeFormat(navigator.language, { ...(old ? { day: 'numeric', month: 'short' } : { weekday: 'short' }), hour: '2-digit', minute: '2-digit' }).format(at);
  return german ? `Kopie, Stand ${when}` : `copy, as of ${when}`;
};

// tab: what the wrapper (boot.js) lends: wisp, signin, epoch, own, report, load, run, deliver,
// send, endpoint, push, show, note, goodbye, stop, keepsChanged, unregister.
export function createStandIn(tab) {
  const { wisp, epoch, own, report } = tab;
  const dbName = `mist:${wisp}`;
  const cacheName = `mist:${wisp}:${epoch}`;
  const mark = marker(`mist:standin:${wisp}`);
  // A page in a frame keeps nothing, and neither does one the browser gives no means to.
  const canKeep = window.top === window && isSecureContext && Boolean(tab.signin) && 'indexedDB' in window && 'caches' in window && mark.works;

  let dev = inMemory();
  let keeps = canKeep && mark.get() !== null;
  let stored = false; // dev is the device's own store
  let inst = null; // the running stand-in
  let wanted = null; // what the host said there should be
  let ready = Promise.resolve();
  let swapping = Promise.resolve();
  let named = new Map(); // module name -> hash of the code the host last sent for it
  let here = 'no';
  let asOf = null; // when the backbone was last there
  let identity = null;
  let retiring = false;
  let over = false;
  const lines = { out: line(), in: line(), code: line(), send: line() };

  // ---- from the copy, before the tab connects

  async function start() {
    if (!keeps) return;
    if (!(await openStore())) return;
    const [signin, was, seen, code, names] = await Promise.all(['signin', 'epoch', 'seen', 'code', 'named'].map((k) => dev.get('fixed', k)));
    const another = signin !== undefined && signin !== tab.signin;
    if (another || (seen && Date.now() - seen.contact > days(code) * DAY)) {
      const unsent = (await dev.keys('out')).length;
      await wipe('copy');
      if (unsent) tab.note(droppedText(unsent));
      return;
    }
    if (was !== undefined && was !== epoch) return cleanStart();
    await dev.expire(Date.now());
    named = new Map(names);
    asOf = seen?.asOf ?? null;
    identity = seen?.identity ?? null;
    if (!code) return;
    // One that hangs the page at its start would do so at every opening, before the host could
    // replace it. So after three starts that never came to their end, one opening does without
    // it. Only one: a phone that closes the app early looks the same from here.
    const tries = Number(mark.get()) || 0;
    if (tries >= HUNG) {
      mark.set(String(HUNG - 1));
      return;
    }
    mark.set(String(tries + 1));
    const lives = () => { if (keeps && Number(mark.get())) mark.set('ok'); };
    addEventListener('pagehide', lives, { once: true });
    wanted = code;
    await install(code);
    setTimeout(lives, 300);
  }

  // A new epoch: whatever lies here may come from someone who had taken over the edge. All of
  // it goes, except the person's own unsent words, which are data and leave at the next contact.
  async function cleanStart() {
    await dev.clear(['fixed', 'kept', 'shares']);
    if (own) {
      for (const { name } of await indexedDB.databases?.() ?? []) if (name !== dbName) await drop(name);
      for (const name of await caches.keys()) if (name !== cacheName) await caches.delete(name);
      localStorage.clear();
      sessionStorage.clear();
    }
    mark.set('ok');
    await dev.put('fixed', 'signin', tab.signin);
    await dev.put('fixed', 'epoch', epoch);
  }

  async function openStore() {
    try {
      dev = await limit(onDisk(dbName, () => { dev = inMemory(); stored = false; }), 'opening this device\'s store');
      return (stored = true);
    } catch (err) {
      report(err, { phase: 'stand-in store' });
      return false;
    }
  }

  // ---- what the host says of the stand-in, around it

  function told(next) {
    if (over) return;
    if (!next) {
      wanted = null;
      if (inst || keeps) swapping = swapping.then(retire).catch((err) => report(err, { phase: 'framework' }));
      return;
    }
    retiring = false;
    const same = wanted && inst && wanted.name === next.name && wanted.code === next.code;
    wanted = next;
    if (same) {
      Object.assign(inst, { version: next.version, days: next.days });
      swapping = swapping.then(keep).catch((err) => report(err, { phase: 'stand-in store' }));
      tab.send({ t: 'standin.status', name: next.name, version: next.version, ok: true });
      return;
    }
    install(next, keep);
  }

  // The code is kept whether or not it runs: a broken one is replaced, not forgotten.
  async function keep() {
    if (!canKeep || !wanted) return;
    const first = !keeps;
    keeps = true;
    if (mark.get() !== 'ok') mark.set('ok');
    if (!stored) {
      if (!(await openStore())) return;
      tab.offerShares();
    }
    const { name, version, code, days: d } = wanted;
    await dev.put('fixed', 'code', { name, version, code, days: d });
    await dev.put('fixed', 'signin', tab.signin);
    await dev.put('fixed', 'epoch', epoch);
    await dev.put('fixed', 'named', [...named]);
    await seenNow();
    // Neither of these holds up the stand-in.
    if (first) tab.keepsChanged(true);
    keepPage().catch((err) => report(err, { phase: 'stand-in store' }));
  }

  // The page itself and the fixed files it has loaded, so that it opens without a network. From
  // the next opening on the service worker sees to that.
  async function keepPage() {
    const cache = await caches.open(cacheName);
    const files = performance.getEntriesByType('resource').map((e) => new URL(e.name))
      .filter((u) => u.origin === location.origin && u.pathname.startsWith('/_/')).map((u) => u.pathname);
    const base = `/w/${wisp}/`;
    await Promise.allSettled([base, `${base}icon.svg`, `${base}manifest.webmanifest`, ...new Set(files)]
      .map(async (path) => { if (!(await cache.match(path))) await cache.add(path); }));
  }

  // Taken away by the agent. What the person said through it still goes to the backbone.
  async function retire() {
    if (inst) teardown(inst, 'remove');
    inst = null;
    label();
    if (!keeps) return;
    retiring = true;
    await retired();
  }

  async function retired() {
    if (!retiring || (await dev.keys('out')).length) return;
    retiring = false;
    await wipe('retired');
    tab.keepsChanged(false);
  }

  // ---- swapping it

  // before: runs once this version's turn has come.
  function install(next, before = null) {
    let go;
    ready = new Promise((r) => { go = r; });
    swapping = swapping.then(async () => {
      try { await before?.(); } catch (err) { report(err, { phase: 'stand-in store' }); }
      await swapTo(next, go);
    }).catch((err) => report(err, { phase: 'framework' })).finally(go);
    return swapping;
  }

  async function swapTo(next, go) {
    const { name, version } = next;
    const failed = (phase, err) => {
      report(err, { module: name, version, phase: `stand-in ${phase}` });
      tab.send({ t: 'standin.status', name, version, ok: false, phase, running: inst?.version ?? null });
    };
    let mod;
    try { mod = await limit(tab.load(name, version, next.code), 'loading it'); } catch (err) { failed('import', err); return; }
    if (over || wanted !== next) return;
    const prev = inst;
    const handoff = prev ? teardown(prev, 'swap') : undefined;
    const at = { ...next, cleanups: [], main: null, on: { out: [], in: [], code: [], here: [], taken: [] } };
    inst = at;
    try {
      const mount = typeof mod.default === 'function' ? mod.default : mod.mount;
      const mounting = mount?.((at.ctx = makeCtx(at, handoff, prev?.version ?? null)));
      go(); // what passes from here on goes through the handlers it has set by now
      const cleanup = await limit(mounting, 'mounting it');
      if (typeof cleanup === 'function') at.main = cleanup;
      tab.send({ t: 'standin.status', name, version, ok: true });
    } catch (err) {
      teardown(at, 'remove');
      if (inst === at) inst = null;
      failed('mount', err);
    }
    label();
  }

  function teardown(at, why) {
    let handoff;
    const fail = (err) => report(err, { module: at.name, version: at.version, phase: 'stand-in unmount' });
    if (at.main) try { handoff = at.main(why); } catch (err) { fail(err); }
    at.main = null;
    for (const fn of at.cleanups.splice(0).reverse()) try { fn(); } catch (err) { fail(err); }
    return handoff;
  }

  // ---- what passes

  // True: goes on, unchanged. False: the stand-in has dealt with it. Whatever goes wrong in it,
  // or takes too long, passes by it.
  async function ask(kind, ...args) {
    await ready;
    const at = inst;
    if (!at) return true;
    for (const fn of [...at.on[kind]]) {
      try {
        if (await limit(fn(...args), `its ${kind} handler`) === false) return false;
      } catch (err) {
        report(err, { module: at.name, version: at.version, phase: `stand-in ${kind}` });
        return true;
      }
    }
    return true;
  }

  function fromBoard(data, module) {
    const said = wire(data);
    lines.out(async () => { if (await ask('out', said, { module })) tab.send({ t: 'msg', module, data: said }); });
  }

  function fromBackbone(data, to) {
    lines.in(async () => { if (await ask('in', data, to)) tab.deliver(data, to); });
  }

  // modules: all that the host wants this tab to run. kept: what runs from the copy while the
  // host has not yet said everything; its names hold until then.
  function fromHost(modules, kept, apply) {
    return lines.code(async () => {
      const names = await Promise.all(modules.map(async (m) => [m.name, await keyOf(m.code)]));
      named = new Map([...kept.filter((m) => named.has(m.name)).map((m) => [m.name, named.get(m.name)]), ...names]);
      if (stored) await dev.put('fixed', 'named', [...named]).catch((err) => report(err, { phase: 'stand-in store' }));
      if (await ask('code', [...modules, ...kept].map((m) => ({ ...m })))) await apply();
    });
  }

  // Only code the host has named at the last contact: what someone who had taken over the edge
  // slipped in does not outlive that.
  async function run(list) {
    const good = [];
    for (const m of list ?? []) {
      const key = await keyOf(m?.code);
      if (key && named.get(m.name) === key) good.push({ name: m.name, version: m.version, code: m.code });
      else report(new Error(`ctx.run: ${m?.name}@${m?.version} is not the code the host last named`), { module: inst?.name, version: inst?.version, phase: 'stand-in run' });
    }
    await tab.run(good);
  }

  // ---- what must reach the backbone

  const sent = new Map(); // id -> when, on this connection, without an answer yet
  const again = new Set(); // sent a second time although the edge has it
  let since = 0;
  let pumping = null;

  // Written down first, then sent, and kept until the backbone has taken it.
  function toBackbone(data, { module = inst?.name } = {}) {
    const said = wire(data);
    const size = JSON.stringify(said ?? null).length;
    if (size > MOST.bytes) throw new RangeError(`ctx.toBackbone: ${size} characters, more than ${MOST.bytes}; send it in pieces`);
    const id = `${String(Date.now()).padStart(14, '0')}-${String(++seq).padStart(6, '0')}-${[...crypto.getRandomValues(new Uint8Array(9))].map((b) => b.toString(36).padStart(2, '0')).join('')}`;
    return lines.send(async () => {
      if ((await dev.keys('out')).length >= MOST.entries) throw new Error(`ctx.toBackbone: ${MOST.entries} messages wait already`);
      await dev.put('out', id, { id, module, data: said, at: Date.now() });
      pump();
      return id;
    });
  }

  function pump() {
    pumping ??= lines.send(async () => {
      pumping = null;
      if (here === 'no' || over) return;
      const now = Date.now();
      let flying = 0;
      for (const e of await dev.all('out')) {
        const at = sent.get(e.id);
        if (at !== undefined && now - at < AGAIN_MS) { flying++; continue; }
        // The edge has it on its disk, and hands it over as soon as the backbone is there. Only
        // if that brings no answer is it sent once more; the host drops what it has had.
        if (e.held && (here !== 'yes' || again.has(e.id) || now - since < HELD_AGAIN_MS)) continue;
        if (flying >= FLYING) break;
        if (e.held) again.add(e.id);
        else sent.set(e.id, now);
        flying++;
        tab.sendNow({ t: 'msg', id: e.id, module: e.module, data: e.data });
      }
    });
    return pumping;
  }
  setInterval(() => { if (here !== 'no' && (inst || retiring)) pump(); }, 5000);

  function heldByEdge(id) {
    lines.send(async () => {
      sent.delete(id);
      const e = await dev.get('out', id);
      if (e && !e.held) await dev.put('out', id, { ...e, held: true });
      pump();
    });
  }

  function taken(id) {
    lines.send(async () => {
      sent.delete(id);
      again.delete(id);
      if (!(await dev.get('out', id))) return;
      await dev.delete('out', id);
      lines.in(() => tellAll('taken', id));
      if (retiring) await retired();
      pump();
    });
  }

  // ---- who is there

  function connection(state, who) {
    if (over) return;
    const was = here;
    here = state;
    if (was === 'yes' || state === 'yes') asOf = Date.now();
    if (who !== undefined) identity = who;
    if (state !== 'no') {
      sent.clear();
      again.clear();
      since = Date.now();
      seenNow();
      // What went to the edge may have arrived while this device was closed.
      if (state === 'yes') {
        lines.send(async () => {
          const ids = (await dev.all('out')).filter((e) => e.held).map((e) => e.id);
          if (ids.length) tab.sendNow({ t: 'waiting', ids });
        });
      }
      pump();
    }
    label();
    if (state !== was) lines.in(() => tellAll('here', state));
  }

  async function tellAll(kind, value) {
    await ready;
    const at = inst;
    for (const fn of [...at?.on[kind] ?? []]) {
      try { await limit(fn(value), `its ${kind} handler`); } catch (err) { report(err, { module: at.name, version: at.version, phase: `stand-in ${kind}` }); }
    }
  }

  // contact: when the server last answered, whoever stands behind it. That is what the copy's
  // age counts from; the backbone may be away for longer.
  async function seenNow() {
    if (here === 'yes') asOf = Date.now();
    if (stored && here !== 'no') await dev.put('fixed', 'seen', { contact: Date.now(), asOf, identity }).catch((err) => report(err, { phase: 'stand-in store' }));
  }
  setInterval(seenNow, SEEN_MS);

  // After a moment, so that it does not flash up at every opening; and once, whatever happens
  // meanwhile (each attempt to connect comes by here).
  let labelTimer = null;
  function label() {
    if (!(inst || keeps) || here === 'yes' || over) {
      clearTimeout(labelTimer);
      labelTimer = null;
      tab.show(null);
    } else labelTimer ??= setTimeout(() => tab.show(copyText(asOf)), 1500);
  }

  // ---- deleting

  // 'retired': what this file has put here. 'copy': all the wisp has here. 'signed-out': that,
  // the push subscription and the service worker. On an origin that serves other wisps, too,
  // only what bears this one's name.
  async function wipe(level) {
    const old = dev;
    dev = inMemory();
    stored = false;
    keeps = false;
    named = new Map();
    await old.close();
    mark.drop();
    if (!canKeep) return;
    const all = own && level !== 'retired';
    const dbs = all ? (await indexedDB.databases?.() ?? []).map((d) => d.name) : [];
    for (const name of new Set([dbName, ...dbs])) await drop(name);
    for (const name of await caches.keys()) if (all || name.startsWith(`mist:${wisp}:`)) await caches.delete(name);
    if (all) {
      localStorage.clear();
      sessionStorage.clear();
    } else if (level !== 'retired') sessionStorage.removeItem(`mist:endpoint:${wisp}`);
    if (level === 'signed-out') await tab.unregister();
  }

  // For a button "delete from this phone". The stand-in runs on, with an empty store.
  async function forget() {
    const names = named;
    await wipe('copy');
    named = names;
    await keep();
  }

  // True if there was anything to do here: without a stand-in the tab stays as it is.
  async function signedOut() {
    if (over || !(keeps || inst || wanted)) return over;
    over = true;
    here = 'no';
    if (!stored && keeps) await openStore();
    const unsent = await dev.keys('out').then((k) => k.length, () => 0);
    if (inst) teardown(inst, 'remove');
    inst = null;
    label();
    tab.stop();
    try { await wipe('signed-out'); } catch (err) { report(err, { phase: 'stand-in store' }); }
    tab.goodbye(signedOutText(unsent));
    return true;
  }

  // ---- what another app shared (sw.js lays it down)

  async function shares() {
    const all = await dev.all('shares');
    for (const s of all) if (s.until <= Date.now()) await dev.delete('shares', s.id);
    return all.filter((s) => s.until > Date.now());
  }

  // ---- its ctx

  function makeCtx(at, handoff, previous) {
    const on = (kind) => (fn) => {
      at.on[kind].push(fn);
      const off = () => { at.on[kind] = at.on[kind].filter((x) => x !== fn); };
      at.cleanups.push(off);
      return off;
    };
    return {
      handoff,
      module: { name: at.name, version: at.version, previous },
      endpoint: tab.endpoint,
      push: tab.push,
      onOut: on('out'),
      onIn: on('in'),
      onCode: on('code'),
      onHere: on('here'),
      onTaken: on('taken'),
      toBackbone,
      toBoard: (data, to) => tab.deliver(wire(data), to),
      run,
      waiting: () => dev.all('out').then((all) => all.map(({ id, module, data, at: when }) => ({ id, module, data, at: when }))),
      get here() { return here; },
      get lastContact() { return here === 'yes' ? Date.now() : asOf; },
      store: {
        async get(key) {
          const e = await dev.get('kept', String(key));
          return e && e.until > Date.now() ? e.value : undefined;
        },
        set: (key, value, { days: d } = {}) => dev.put('kept', String(key), { value, until: Date.now() + Math.min(d > 0 ? d : Infinity, days(at)) * DAY }),
        delete: (key) => dev.delete('kept', String(key)),
        keys: () => dev.keys('kept'),
      },
      forget,
      onShare: (fn) => tab.onShare(at, fn),
      listen(target, type, fn, opts) {
        target.addEventListener(type, fn, opts);
        const off = () => target.removeEventListener(type, fn, opts);
        at.cleanups.push(off);
        return off;
      },
      cleanup: (fn) => { at.cleanups.push(fn); },
    };
  }

  return {
    start, told, fromBoard, fromBackbone, fromHost, connection, signedOut, held: heldByEdge, taken,
    // Whether messages and code pass through here at all.
    get active() { return Boolean(inst || wanted); },
    get keeps() { return keeps; },
    get identity() { return identity; },
    get ctx() { return inst?.ctx ?? null; },
    shares,
    shareDone: (id) => dev.delete('shares', id),
  };
}

let seq = 0;
const days = (standin) => (standin?.days > 0 ? standin.days : 30);

// What would arrive if it went over the wire now: later changes to the object don't matter.
const wire = (data) => (data === undefined ? undefined : JSON.parse(JSON.stringify(data)));

async function keyOf(code) {
  if (typeof code !== 'string') return null;
  if (!globalThis.crypto?.subtle) return code; // an insecure page: nothing is kept there anyway
  const sum = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return [...new Uint8Array(sum)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// One after the other, whatever each of them does.
function line() {
  let tail = Promise.resolve();
  return (fn) => {
    const mine = tail.then(fn);
    tail = mine.catch(() => {});
    return mine;
  };
}

function limit(value, what, ms = LIMIT_MS) {
  if (typeof value?.then !== 'function') return value;
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${what} took longer than ${ms / 1000} s`)), ms); });
  return Promise.race([value, late]).finally(() => clearTimeout(timer));
}

// In localStorage, because it is there at once: null (nothing kept here), 'ok', or how often
// in a row a start of the stand-in has not come to its end.
function marker(key) {
  const safely = (fn) => { try { return fn(); } catch { return null; } };
  return {
    works: safely(() => { localStorage.setItem(`${key}?`, ''); localStorage.removeItem(`${key}?`); return true; }) === true,
    get: () => safely(() => localStorage.getItem(key)),
    set: (v) => safely(() => localStorage.setItem(key, v)),
    drop: () => safely(() => localStorage.removeItem(key)),
  };
}

const drop = (name) => new Promise((r) => {
  const q = indexedDB.deleteDatabase(name);
  q.onsuccess = q.onerror = r;
  setTimeout(r, 2000); // another tab may hold it open; it goes when that one lets go
});

// Two stores with the same face: on the device, and for this page only.
async function onDisk(name, gone) {
  const db = await new Promise((yes, no) => {
    const q = indexedDB.open(name, 1);
    q.onupgradeneeded = () => {
      for (const s of STORES) q.result.createObjectStore(s);
      q.transaction.objectStore('kept').createIndex('until', 'until');
    };
    q.onsuccess = () => yes(q.result);
    q.onerror = () => no(q.error);
  });
  // Another tab deletes it: nothing of this one goes there any more.
  db.onversionchange = () => { db.close(); gone(); };
  db.onclose = gone; // the browser did, at the person's word
  const tx = (stores, mode, fn) => new Promise((yes, no) => {
    const t = db.transaction(stores, mode, { durability: 'strict' });
    const q = fn(t);
    t.oncomplete = () => yes(q?.result);
    t.onerror = t.onabort = () => no(t.error ?? new Error('the store took nothing'));
  });
  const one = (mode, fn) => (s, ...args) => tx([s], mode, (t) => fn(t.objectStore(s), ...args));
  return {
    get: one('readonly', (s, k) => s.get(k)),
    put: one('readwrite', (s, k, v) => s.put(v, k)),
    delete: one('readwrite', (s, k) => s.delete(k)),
    keys: one('readonly', (s) => s.getAllKeys()),
    all: one('readonly', (s) => s.getAll()),
    clear: (stores) => tx(stores, 'readwrite', (t) => { for (const s of stores) t.objectStore(s).clear(); }),
    expire: (now) => tx(['kept'], 'readwrite', (t) => {
      const s = t.objectStore('kept');
      const q = s.index('until').openKeyCursor(IDBKeyRange.upperBound(now));
      q.onsuccess = () => { if (q.result) { s.delete(q.result.primaryKey); q.result.continue(); } };
    }),
    close: async () => { db.onversionchange = db.onclose = null; db.close(); },
  };
}

function inMemory() {
  const maps = Object.fromEntries(STORES.map((s) => [s, new Map()]));
  return {
    get: async (s, k) => maps[s].get(k),
    put: async (s, k, v) => { maps[s].set(k, structuredClone(v)); },
    delete: async (s, k) => { maps[s].delete(k); },
    keys: async (s) => [...maps[s].keys()].sort(),
    all: async (s) => [...maps[s].keys()].sort().map((k) => maps[s].get(k)),
    clear: async (stores) => { for (const s of stores) maps[s].clear(); },
    expire: async () => {},
    close: async () => {},
  };
}

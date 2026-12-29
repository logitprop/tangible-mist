// The wisp's service worker. It shows what is pushed at once (Safari revokes permission
// otherwise), and opens or focuses the wisp when the notification is tapped. For a wisp with a
// stand-in (?keep) it also opens the page without a network. None of the agent's code runs
// here: a broken service worker locks people out, and nothing could be pushed to repair it.
//
// The server puts a line before this one: self.MIST = { own, epoch }.
const { own, epoch } = self.MIST;
const scope = new URL(self.registration.scope);
const address = new URL(self.location.href);
// The one address it is registered under: /w/<wisp>/sw.js, for that wisp's pages.
const inPlace = /^\/w\/[^/]+\/sw\.js$/.test(address.pathname) && ['', '?keep'].includes(address.search) && new URL('./', address).href === scope.href;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(inPlace ? settle() : leave()));

// The same names as in standin.mjs.
const wisp = scope.pathname.split('/')[2];
const store = `mist:${wisp}`;
const cacheName = `mist:${wisp}:${epoch}`;
const keep = address.search === '?keep';

// A new epoch: the page kept until now goes. (Not the business of the worker for push alone: it
// may start only after the page has kept its first copy.)
async function settle() {
  const old = keep ? (await caches.keys()).filter((name) => name.startsWith(`mist:${wisp}:`) && name !== cacheName) : [];
  for (const name of old) await caches.delete(name);
  await self.clients.claim();
  // A page that is open now may be the old one.
  if (old.length) reloadPages(await self.clients.matchAll({ type: 'window' }));
}

const reloadPages = (pages) => { for (const page of pages) page.navigate(page.url).catch(() => {}); };

// Under any other address it has just taken the place of a worker that someone in control of
// the server once left on this device. It clears up after that one, goes, and loads the open
// pages again, which that one may have made.
async function leave() {
  if (own) await clear({ words: true });
  await self.clients.claim();
  await self.registration.unregister();
  reloadPages(await self.clients.matchAll({ type: 'window' }));
}

// All that lies in this origin's caches and databases; where other wisps live here, too, only
// this one's.
// words: except what the person said and nobody has had yet, and whose it is.
async function clear({ words = false } = {}) {
  for (const name of await caches.keys()) if (own || name.startsWith(`mist:${wisp}:`)) await caches.delete(name);
  const names = own ? (await indexedDB.databases?.() ?? []).map((d) => d.name) : [];
  await Promise.all([...new Set([store, ...names])].map(async (name) => {
    if (words && name.startsWith('mist:') && await onlyWords(name).then(() => true, () => false)) return;
    await new Promise((r) => {
      const q = indexedDB.deleteDatabase(name);
      q.onsuccess = q.onerror = r;
      setTimeout(r, 1000); // an open tab holds it: it goes when that one lets go
    });
  }));
}

// Fails if there is nothing to keep, or if it is no store of ours: then all of it goes.
async function onlyWords(name) {
  if (!(await inStore('out', 'readonly', (s) => s.count(), name))) throw new Error('nothing waits');
  await inStore('fixed', 'readwrite', (s) => { const q = s.getAllKeys(); q.onsuccess = () => { for (const k of q.result) if (k !== 'signin') s.delete(k); }; }, name);
  for (const s of ['kept', 'shares']) await inStore(s, 'readwrite', (x) => x.clear(), name);
}

// ---- the page without a network

const WAIT_MS = 3000;
const NOBODY = [502, 503, 504]; // a proxy says that the server is not there
// The page has just found out whether anybody answers: its files then need not wait for that
// again, each for itself. The page itself always asks.
let deadUntil = 0;

if (inPlace && keep) {
  self.addEventListener('fetch', (event) => {
    const { request } = event;
    const url = new URL(request.url);
    if (request.method === 'POST' && request.mode === 'navigate' && request.destination === 'document' && url.origin === scope.origin && url.pathname === `${scope.pathname}share`) {
      event.respondWith(takeShare(request));
      return;
    }
    if (request.method !== 'GET' || url.origin !== scope.origin) return;
    if (request.mode === 'navigate') {
      if (url.pathname === scope.pathname && request.destination === 'document') event.respondWith(page(event, url));
    } else if (url.pathname.startsWith('/_/') || [`${scope.pathname}icon.svg`, `${scope.pathname}manifest.webmanifest`].includes(url.pathname)) {
      event.respondWith(answer(event, fetch(request), url.pathname, () => true, Date.now() > deadUntil));
    }
  });
}

async function page(event, url) {
  const asking = fetch(url.pathname + url.search, { redirect: 'manual', cache: 'no-store' });
  const res = await answer(event, asking, scope.pathname, (r) => r.headers.get('x-mist') === 'page');
  return res.headers.get('x-mist') === 'signed-out' ? signedOut() : res;
}

// From the network, always; the copy only if nobody answers there. What does answer is never
// replaced by the copy, whatever it says. The copy keeps its headers, the page's policy too.
async function answer(event, asking, path, good, patient = true) {
  const cache = await caches.open(cacheName);
  const stored = asking.then(async (res) => {
    if (res.ok && good(res)) await cache.put(path, res.clone());
    return res;
  });
  event.waitUntil(stored.catch(() => {}));
  const copy = () => cache.match(path);
  let res = null;
  if (patient) {
    try {
      res = await Promise.race([asking.then((r) => r.clone()), new Promise((r) => setTimeout(r, WAIT_MS, null))]);
    } catch {}
  }
  if (res && !NOBODY.includes(res.status)) {
    deadUntil = 0;
    return res;
  }
  const kept = await copy();
  if (!kept) return res ?? asking.then((r) => r.clone());
  deadUntil = Date.now() + 5000;
  return kept;
}

// The server says that this device is not signed in (any more): what lies here goes, and the
// person hears it if something they wrote was never sent.
async function signedOut() {
  const n = await unsent().catch(() => 0);
  const sub = 'PushManager' in self ? await self.registration.pushManager.getSubscription().catch(() => null) : null;
  await sub?.unsubscribe().catch(() => {});
  await clear();
  await self.registration.unregister();
  const german = /^de\b/i.test(navigator.language);
  const title = german ? 'Abgemeldet' : 'Signed out';
  const text = german
    ? `Du bist abgemeldet.${n ? ` ${n} ${n === 1 ? 'Nachricht wurde' : 'Nachrichten wurden'} nicht mehr gesendet.` : ''} Mit einem neuen Einladungslink kommst du wieder hinein.`
    : `You are signed out.${n ? ` ${n} ${n === 1 ? 'message was' : 'messages were'} never sent.` : ''} A new invite link lets you in again.`;
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  // A worker cannot reach these two; the page can.
  const rest = own ? 'localStorage.clear();sessionStorage.clear()' : `localStorage.removeItem(${JSON.stringify(`mist:standin:${wisp}`)});sessionStorage.removeItem(${JSON.stringify(`mist:endpoint:${wisp}`)})`;
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>`
    + `<style>body{font:18px/1.5 -apple-system,system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem}</style><script nonce="${nonce}">${rest}</script></head><body><p>${text}</p></body></html>`, {
    status: 403,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

const unsent = () => inStore('out', 'readonly', (out) => out.count());

// The store of standin.mjs, made here in the same way if it is not there.
async function inStore(name, mode, fn, database = store) {
  const db = await new Promise((yes, no) => {
    const q = indexedDB.open(database, 1);
    q.onupgradeneeded = () => {
      for (const s of ['fixed', 'kept', 'out', 'shares']) q.result.createObjectStore(s);
      q.transaction.objectStore('kept').createIndex('until', 'until');
    };
    q.onsuccess = () => yes(q.result);
    q.onerror = q.onblocked = no;
  });
  try {
    return await new Promise((yes, no) => {
      const t = db.transaction(name, mode);
      const q = fn(t.objectStore(name));
      t.oncomplete = () => yes(q?.result);
      t.onerror = t.onabort = () => no(t.error);
    });
  } finally { db.close(); }
}

// ---- what another app shares with the wisp

const SHARE = { bytes: 20 * 1024 * 1024, files: 20, text: 100000, waiting: 5, ms: 86400000 };

// The form that the system's share sheet sends, taken before it leaves the device. Any website
// can send one, too, so it is only laid down here for the wisp to ask about, and the oldest
// make room. Nothing else of the form is looked at; what a file is, whoever takes it finds out.
async function takeShare(request) {
  let how = 'ok';
  try {
    const form = await request.formData();
    const text = (key) => { const v = form.get(key); return typeof v === 'string' ? v.slice(0, SHARE.text) : ''; };
    const files = form.getAll('files').filter((f) => f instanceof File && f.size).slice(0, SHARE.files);
    const share = { title: text('title'), text: text('text'), url: text('url'), files };
    if (files.reduce((sum, f) => sum + f.size, 0) > SHARE.bytes) how = 'large';
    else if (files.length || share.title || share.text || share.url) {
      const now = Date.now();
      const old = (await inStore('shares', 'readonly', (s) => s.getAllKeys())).filter((k) => Number(k.split('-')[0]) > now - SHARE.ms);
      const keepers = new Set(old.sort().slice(-(SHARE.waiting - 1)));
      const id = `${String(now).padStart(14, '0')}-${crypto.randomUUID()}`;
      // As bytes: not every browser keeps a File in a database.
      share.files = await Promise.all(files.map(async (f) => ({ name: f.name, type: f.type, bytes: await f.arrayBuffer() })));
      await inStore('shares', 'readwrite', (s) => {
        const q = s.getAllKeys();
        q.onsuccess = () => { for (const k of q.result) if (!keepers.has(k)) s.delete(k); };
        s.put({ id, at: now, until: now + SHARE.ms, ...share }, id);
      });
    } else how = 'empty';
  } catch { how = 'failed'; }
  return Response.redirect(`${scope.href}?share=${how}`, 303);
}

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data?.json() ?? {}; } catch { data = { body: event.data?.text() ?? '' }; }
  event.waitUntil(self.registration.showNotification(data.title || 'New message', {
    body: data.body ?? '',
    // One with the tag of an earlier one takes its place, and says so with a sound again:
    // without renotify Android replaces it in silence.
    ...(data.tag ? { tag: data.tag, renotify: data.renotify !== false } : {}),
    data: { url: data.url || self.registration.scope },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || self.registration.scope, self.registration.scope).href;
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const tab = open.find((c) => c.url.startsWith(self.registration.scope));
    if (tab) return tab.focus();
    return self.clients.openWindow(url);
  })());
});

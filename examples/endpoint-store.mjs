// A tab's state as an ordinary module. One JSON tree behind a deep Proxy: mutations
// anywhere are noticed, batched per microtask, and reported to watchers. It is kept in
// sessionStorage, so a reload of the tab gets it back, and parked on globalThis, so it
// survives its own swap and other modules can reach it. Push it before the modules
// that use it.
//
//   const off = store.watch(render); ctx.cleanup(off);   store.state.count++
//   mist eval <hub> <endpoint> 'return store.raw()'      the agent reading it

export default function mount(ctx) {
  const key = `store:${ctx.endpoint.id}`;
  if (!globalThis.store) {
    let initial = {};
    try { initial = JSON.parse(sessionStorage.getItem(key) ?? '{}'); } catch {}
    globalThis.store = createStore(initial);
  }
  let timer = null;
  const off = globalThis.store.watch(() => {
    clearTimeout(timer);
    timer = setTimeout(() => sessionStorage.setItem(key, JSON.stringify(globalThis.store.raw())), 200);
  });
  ctx.cleanup(() => { off(); clearTimeout(timer); });
}

function createStore(root) {
  const proxyOf = new WeakMap();
  const targetOf = new WeakMap();
  const watchers = new Set();
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    for (const fn of [...watchers]) {
      // Rethrown on its own so the wrapper reports it against the watcher's module.
      try { fn(); } catch (err) { queueMicrotask(() => { throw err; }); }
    }
  };
  const touch = () => { if (!scheduled) { scheduled = true; queueMicrotask(flush); } };
  const isObj = (v) => v !== null && typeof v === 'object';
  const unwrap = (v) => (isObj(v) && targetOf.has(v) ? targetOf.get(v) : v);
  const wrap = (obj) => {
    if (!isObj(obj)) return obj;
    let p = proxyOf.get(obj);
    if (!p) {
      p = new Proxy(obj, {
        get: (t, k, r) => wrap(Reflect.get(t, k, r)),
        set: (t, k, v) => { t[k] = unwrap(v); touch(); return true; },
        deleteProperty: (t, k) => { delete t[k]; touch(); return true; },
      });
      proxyOf.set(obj, p);
      targetOf.set(p, obj);
    }
    return p;
  };
  return {
    state: wrap(root),
    raw: () => root,
    watch(fn) { watchers.add(fn); return () => watchers.delete(fn); },
  };
}

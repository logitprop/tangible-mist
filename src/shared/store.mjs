// One plain-JSON state tree behind a deep Proxy. Mutations anywhere in the tree are
// noticed, batched to one microtask, and reported to onChange and to watchers.
// Code is swapped around the store, never through it, so the root object keeps its
// identity for the life of the page or worker.

export function createStore(initial, { onChange, onWatcherError } = {}) {
  const root = isObject(initial) ? initial : {};
  const proxyOf = new WeakMap();
  const targetOf = new WeakMap();
  const watchers = new Set();
  let scheduled = false;

  const flush = () => {
    scheduled = false;
    onChange?.();
    for (const w of [...watchers]) {
      try { w.fn(); } catch (err) { onWatcherError?.(err, w.owner); }
    }
  };
  const touch = () => {
    if (!scheduled) { scheduled = true; queueMicrotask(flush); }
  };
  const unwrap = (v) => (isObject(v) && targetOf.has(v) ? targetOf.get(v) : v);
  const wrap = (obj) => {
    if (!isObject(obj)) return obj;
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
    snapshot: () => JSON.parse(JSON.stringify(root)),
    // path: array of keys; [] replaces the whole tree in place.
    set(path, value) {
      if (path.length === 0) {
        for (const k of Object.keys(root)) delete root[k];
        Object.assign(root, isObject(value) ? value : {});
      } else {
        let o = root;
        for (const k of path.slice(0, -1)) {
          if (!isObject(o[k])) o[k] = {};
          o = o[k];
        }
        if (value === undefined) delete o[path.at(-1)];
        else o[path.at(-1)] = value;
      }
      touch();
    },
    get(path) {
      let o = root;
      for (const k of path) { if (!isObject(o)) return undefined; o = o[k]; }
      return o;
    },
    watch(fn, owner) {
      const w = { fn, owner };
      watchers.add(w);
      return () => watchers.delete(w);
    },
  };
}

export function parsePath(s) {
  if (!s || s === '.' || s === '/') return [];
  return s.split(/[./]/).filter(Boolean).map((k) => (/^\d+$/.test(k) ? Number(k) : k));
}

function isObject(v) {
  return v !== null && typeof v === 'object';
}

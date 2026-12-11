const NS = 'http://www.w3.org/2000/svg';
const BLUE = '#2a6fdb';
const RED = '#d93025';

export default function mount(ctx) {
  const app = ctx.root.parentElement;
  app.querySelector('[data-module="arch"]')?.after(ctx.root);
  const S = (tag, attrs = {}, parent) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    parent?.append(n);
    return n;
  };
  const T = (parent, x, y, s, attrs = {}) => { const t = S('text', { x, y, 'font-size': 12, ...attrs }, parent); t.textContent = s; return t; };
  const lines = (parent, x, y, arr, attrs = {}) => arr.forEach((s, i) => T(parent, x, y + i * 17, s, attrs));

  const wrap = document.createElement('div');
  wrap.style.cssText = 'font:13px/1.4 -apple-system,system-ui,sans-serif;max-width:1100px;margin:28px auto 0;padding:0 16px;color:#222';
  wrap.innerHTML = `<div style="display:flex;align-items:baseline;gap:14px;flex-wrap:wrap">
    <h2 style="margin:0;font-size:19px;font-weight:600">Inside a tab: modules and swaps</h2>
    <span style="opacity:.65">one swap, replayed step by step; click a step to hold it, click again to resume</span></div>`;
  const svg = S('svg', { viewBox: '0 0 1000 600', style: 'width:100%;height:auto;font-family:-apple-system,system-ui,sans-serif;margin-top:8px' });
  wrap.append(svg);
  const note = document.createElement('p');
  note.style.cssText = 'margin:4px 0 0;opacity:.7';
  note.textContent = 'Backbone modules follow the same contract and the same swap, minus the DOM: they run in a worker thread on the VM, and their ctx has onMessage, onJoin, send, push and notify instead of root.';
  wrap.append(note);
  ctx.root.append(wrap);

  // the tab
  S('rect', { x: 20, y: 20, width: 380, height: 390, rx: 10, fill: '#fff', stroke: '#888' }, svg);
  S('rect', { x: 20, y: 20, width: 380, height: 62, rx: 10, fill: '#eee', stroke: '#888' }, svg);
  T(svg, 34, 42, 'tab wrapper · fixed (boot.js)', { 'font-weight': 600, fill: '#555' });
  const chips = {};
  let cx = 34;
  for (const c of ['socket', 'loader', 'errors', 'heartbeat', 'eval']) {
    const w = 14 + c.length * 7;
    chips[c] = S('rect', { x: cx, y: 52, width: w, height: 22, rx: 11, fill: '#f6f6f6', stroke: '#aaa' }, svg);
    T(svg, cx + 7, 67, c, { fill: '#555' });
    cx += w + 6;
  }
  const names = [...app.querySelectorAll(':scope > [data-module]')].map((e) => e.dataset.module).slice(0, 3);
  const demo = names.includes('hello') ? 'hello' : names.at(-1);
  const slots = {};
  names.forEach((name, i) => {
    const y = 96 + i * 72;
    slots[name] = S('rect', { x: 36, y, width: 348, height: 62, rx: 8, fill: '#e8f0fe', stroke: BLUE }, svg);
    T(svg, 50, y + 24, name, { 'font-weight': 600, 'font-size': 13, fill: '#1a4fa0' });
    T(svg, 50, y + 44, 'its root element · mount(ctx) · its cleanups', { fill: '#1a4fa0' });
  });
  const globals = S('rect', { x: 36, y: 318, width: 168, height: 36, rx: 6, fill: '#f6f6f6', stroke: '#aaa' }, svg);
  T(svg, 46, 341, 'globals (window.*)', { fill: '#555' });
  const storage = S('rect', { x: 216, y: 318, width: 168, height: 36, rx: 6, fill: '#f6f6f6', stroke: '#aaa' }, svg);
  T(svg, 226, 341, 'session/localStorage', { fill: '#555' });
  const moduleMap = S('rect', { x: 36, y: 364, width: 348, height: 34, rx: 6, fill: '#f6f6f6', stroke: '#aaa' }, svg);
  T(svg, 46, 386, 'module map: every version ever imported', { fill: '#555' });

  // the steps of one swap
  const steps = [
    ['The agent pushes a new version', `the host stores ${demo}'s code as the next version and sends it down the socket`, [chips.socket]],
    ['The loader imports it', 'from a blob: URL. If that fails, the old version keeps running, and the error is reported', [chips.loader, moduleMap]],
    ['The old version is cleaned up', 'its cleanup runs, and what that returns is kept for the successor; everything it got through ctx is dropped', [slots[demo]], RED],
    ['Its root element is replaced', 'by a fresh, empty one in the same spot: the old DOM goes', [slots[demo]], RED, '5 4'],
    ['The new mount(ctx) runs', 'with ctx.handoff, building into that root. If it throws: an error box in that spot, the error reported, no rollback', [slots[demo]], BLUE],
    ['The tab reports back', `"running ${demo}@next" (or the failure) to the host, where the agent can read it`, [chips.socket]],
  ];
  const stepEls = steps.map(([title, detail], i) => {
    const y = 44 + i * 58;
    const g = S('g', { style: 'cursor:pointer' }, svg);
    const c = S('circle', { cx: 446, cy: y, r: 12, fill: '#ddd' }, g);
    const n = T(g, 446, y + 4, String(i + 1), { 'text-anchor': 'middle', 'font-weight': 600, fill: '#555' });
    const t = T(g, 468, y - 2, title, { 'font-weight': 600, 'font-size': 13 });
    const d = T(g, 468, y + 15, detail, { fill: '#555' });
    if (detail.length > 82) {
      const cut = detail.lastIndexOf(' ', 82);
      d.textContent = detail.slice(0, cut);
      T(g, 468, y + 31, detail.slice(cut + 1), { fill: '#555' });
    }
    g.addEventListener('click', () => { held = held === i ? null : i; show(i); });
    return { c, n, t };
  });

  // what survives
  const panel = (x, w, title, items, fill, stroke, dash) => {
    S('rect', { x, y: 430, width: w, height: 160, rx: 10, fill, stroke, ...(dash ? { 'stroke-dasharray': '6 4' } : {}) }, svg);
    T(svg, x + 14, 454, title, { 'font-weight': 600, 'font-size': 13 });
    lines(svg, x + 14, 476, items, { fill: '#333' });
  };
  panel(20, 300, 'Lost in a swap, unless handed off', [
    "the old version's module-scope variables",
    'its DOM (the root is replaced)',
    'listeners, handlers and watchers it',
    'registered through ctx (always)',
  ], '#fdecea', RED);
  panel(340, 300, 'Kept', [
    'every other module, untouched',
    'globals (window.*), storage, IndexedDB',
    "the socket and the tab's identity",
    'never freed: the old code in the module map',
  ], '#e6f4ea', '#1e9e5a');
  panel(660, 320, 'Handed off', [
    "Whatever the old version's cleanup returns,",
    'its successor gets as ctx.handoff: in',
    'memory, as is (DOM nodes, sockets, an',
    'AudioContext). ctx.module.previous says',
    'which version it replaces.',
  ], '#fff8e6', '#c99a2e');

  const all = [...Object.values(chips), ...Object.values(slots), globals, storage, moduleMap];
  const base = new Map(all.map((el) => [el, { stroke: el.getAttribute('stroke'), sw: el.getAttribute('stroke-width') ?? '1', dash: el.getAttribute('stroke-dasharray') }]));
  let held = null;
  let cur = 0;
  function show(i) {
    cur = i;
    for (const [el, b] of base) {
      el.setAttribute('stroke', b.stroke);
      el.setAttribute('stroke-width', b.sw);
      if (b.dash) el.setAttribute('stroke-dasharray', b.dash); else el.removeAttribute('stroke-dasharray');
    }
    stepEls.forEach((s, j) => {
      s.c.setAttribute('fill', j === i ? BLUE : '#ddd');
      s.n.setAttribute('fill', j === i ? '#fff' : '#555');
      s.t.setAttribute('fill', j === i ? BLUE : '#222');
    });
    const [, , targets, color = BLUE, dash] = steps[i];
    for (const el of targets) {
      if (!el) continue;
      el.setAttribute('stroke', color);
      el.setAttribute('stroke-width', '3');
      if (dash) el.setAttribute('stroke-dasharray', dash);
    }
  }
  show(0);
  const timer = setInterval(() => { if (held === null) show((cur + 1) % steps.length); }, 2200);
  ctx.cleanup(() => clearInterval(timer));
}

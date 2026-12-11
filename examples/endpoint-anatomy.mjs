// What a swap does inside a tab, as a diagram replayed step by step. Needs the relay
// backbone module for the list of this tab's modules.
const NS = 'http://www.w3.org/2000/svg';
const BLUE = '#2a6fdb';
const RED = '#d93025';

export default function mount(ctx) {
  const S = (tag, attrs = {}, parent) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    parent?.append(n);
    return n;
  };
  const T = (parent, x, y, s, attrs = {}) => { const t = S('text', { x, y, 'font-size': 12, ...attrs }, parent); t.textContent = s; return t; };
  const lines = (parent, x, y, arr, attrs = {}) => arr.forEach((s, i) => T(parent, x, y + i * 17, s, attrs));

  const wrap = document.createElement('div');
  wrap.dataset.module = 'anatomy';
  wrap.style.cssText = 'font:13px/1.4 -apple-system,system-ui,sans-serif;max-width:1100px;margin:28px auto 0;padding:0 16px;color:#222';
  wrap.innerHTML = `<div style="display:flex;align-items:baseline;gap:14px;flex-wrap:wrap">
    <h2 style="margin:0;font-size:19px;font-weight:600">Inside a tab: modules and swaps</h2>
    <span style="opacity:.65">one swap, replayed step by step; click a step to hold it, click again to resume</span></div>`;
  const svg = S('svg', { viewBox: '0 0 1000 600', style: 'width:100%;height:auto;font-family:-apple-system,system-ui,sans-serif;margin-top:8px' });
  wrap.append(svg);
  const note = document.createElement('p');
  note.style.cssText = 'margin:4px 0 0;opacity:.7';
  note.textContent = 'Backbone modules follow the same contract and the same swap: they run in a worker thread on the VM, have no DOM, and their ctx has onMessage, onJoin, send, push and notify.';
  wrap.append(note);
  if (ctx.handoff?.el) ctx.handoff.el.replaceWith(wrap);
  else if (document.querySelector('[data-module="arch"]')) document.querySelector('[data-module="arch"]').after(wrap);
  else document.body.append(wrap);

  const base = new Map();
  const reg = (el) => { base.set(el, { stroke: el.getAttribute('stroke'), sw: el.getAttribute('stroke-width') ?? '1', dash: el.getAttribute('stroke-dasharray') }); return el; };

  // the tab
  S('rect', { x: 20, y: 20, width: 380, height: 390, rx: 10, fill: '#fff', stroke: '#888' }, svg);
  S('rect', { x: 20, y: 20, width: 380, height: 62, rx: 10, fill: '#eee', stroke: '#888' }, svg);
  T(svg, 34, 42, 'tab wrapper · fixed (boot.js) · owns no DOM of theirs', { 'font-weight': 600, fill: '#555' });
  const chips = {};
  let cx = 34;
  for (const c of ['socket', 'loader', 'errors', 'heartbeat', 'eval']) {
    const w = 14 + c.length * 7;
    chips[c] = reg(S('rect', { x: cx, y: 52, width: w, height: 22, rx: 11, fill: '#f6f6f6', stroke: '#aaa' }, svg));
    T(svg, cx + 7, 67, c, { fill: '#555' });
    cx += w + 6;
  }
  const slotG = S('g', {}, svg);
  let slots = {};
  let demo = null;
  function drawSlots(mods) {
    for (const el of Object.values(slots)) base.delete(el);
    slotG.replaceChildren();
    slots = {};
    const shown = mods.slice(0, 4);
    demo = shown.find((m) => m.startsWith('hello@')) ?? shown.at(-1) ?? null;
    shown.forEach((m, i) => {
      const y = 96 + i * 54;
      slots[m] = reg(S('rect', { x: 36, y, width: 348, height: 46, rx: 8, fill: '#e8f0fe', stroke: BLUE }, slotG));
      T(slotG, 50, y + 20, m, { 'font-weight': 600, 'font-size': 13, fill: '#1a4fa0' });
      T(slotG, 50, y + 37, 'mount(ctx) · its cleanup(why) · whatever DOM it made', { fill: '#1a4fa0' });
    });
    if (!shown.length) T(slotG, 50, 120, 'waiting for the relay to list this tab\'s modules', { fill: '#999' });
    show(cur);
  }
  const globals = reg(S('rect', { x: 36, y: 318, width: 168, height: 36, rx: 6, fill: '#f6f6f6', stroke: '#aaa' }, svg));
  T(svg, 46, 341, 'globals (window.*)', { fill: '#555' });
  reg(S('rect', { x: 216, y: 318, width: 168, height: 36, rx: 6, fill: '#f6f6f6', stroke: '#aaa' }, svg));
  T(svg, 226, 341, 'session/localStorage', { fill: '#555' });
  const moduleMap = reg(S('rect', { x: 36, y: 364, width: 348, height: 34, rx: 6, fill: '#f6f6f6', stroke: '#aaa' }, svg));
  T(svg, 46, 386, 'module map: every version ever imported', { fill: '#555' });

  // the steps of one swap
  const demoSlot = () => [slots[demo]];
  const steps = [
    ['The agent pushes a new version', 'the host stores the module\'s code as its next version and sends it down the socket', () => [chips.socket]],
    ['The loader imports it', 'from a blob: URL. If that fails, the old version keeps running, and the error is reported', () => [chips.loader, moduleMap]],
    ['The old version is told: swap', "its cleanup('swap') returns whatever it wants to pass on; what it got through ctx is dropped", demoSlot, RED],
    ['Its DOM stays where it is', "unless that cleanup removed it: keeping, removing or handing it over is the module's call", demoSlot, RED, '5 4'],
    ['The new mount(ctx) runs', 'with ctx.handoff. If it throws: the error is reported, a notice appears in the corner, no rollback', demoSlot, BLUE],
    ['The tab reports back', '"running" (or the failure) to the host, where the agent can read it', () => [chips.socket]],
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

  // what a swap does
  const panel = (x, w, title, items, fill, stroke) => {
    S('rect', { x, y: 430, width: w, height: 160, rx: 10, fill, stroke }, svg);
    T(svg, x + 14, 454, title, { 'font-weight': 600, 'font-size': 13 });
    lines(svg, x + 14, 476, items, { fill: '#333' });
  };
  panel(20, 300, 'Dropped in a swap', [
    'listeners, handlers and timers it',
    'registered through ctx',
    'module-scope variables, unless',
    'handed off',
  ], '#fdecea', RED);
  panel(340, 300, 'Kept', [
    'its DOM, until it removes it',
    'every other module, untouched',
    'globals, storage, the socket',
    'never freed: the old code in the',
    'module map',
  ], '#e6f4ea', '#1e9e5a');
  panel(660, 320, 'Handed off', [
    "cleanup(why) is told 'swap' or 'remove'.",
    'On a swap, what it returns reaches the',
    'new version as ctx.handoff, as is: DOM',
    'nodes, sockets, an AudioContext.',
    'ctx.module.previous: the version replaced.',
  ], '#fff8e6', '#c99a2e');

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
    for (const el of targets()) {
      if (!el) continue;
      el.setAttribute('stroke', color);
      el.setAttribute('stroke-width', '3');
      if (dash) el.setAttribute('stroke-dasharray', dash);
    }
  }

  ctx.on((data) => {
    if (data.arch) drawSlots(data.arch.endpoints.find((e) => e.id === ctx.endpoint.id)?.modules ?? []);
  });
  drawSlots(ctx.handoff?.mods ?? []);
  ctx.send({ want: 'arch' });
  const timer = setInterval(() => { if (held === null) show((cur + 1) % steps.length); }, 2200);
  ctx.cleanup(() => clearInterval(timer));
  return (why) => (why === 'swap' ? { el: wrap, mods: Object.keys(slots) } : wrap.remove());
}

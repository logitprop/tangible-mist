const NS = 'http://www.w3.org/2000/svg';
const COLORS = { code: '#2a6fdb', message: '#1e9e5a', state: '#8e44ad', error: '#d93025' };

// A live diagram of the wisp. Needs the relay backbone module for its data.
export default function mount(ctx) {
  const S = (tag, attrs = {}, parent) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    parent?.append(n);
    return n;
  };
  const T = (parent, x, y, s, attrs = {}) => { const t = S('text', { x, y, ...attrs }, parent); t.textContent = s; return t; };
  const box = (g, x, y, w, h, attrs = {}) => S('rect', { x, y, width: w, height: h, rx: 8, fill: '#fafafa', stroke: '#888', ...attrs }, g);
  const chip = (g, x, y, label, swappable = true) => {
    const w = 14 + label.length * 7.2;
    S('rect', { x, y, width: w, height: 22, rx: 11, fill: swappable ? '#e8f0fe' : '#eee', stroke: swappable ? '#2a6fdb' : '#aaa' }, g);
    T(g, x + 7, y + 15, label, { 'font-size': 12, fill: swappable ? '#1a4fa0' : '#555' });
    return w;
  };

  const wrap = document.createElement('div');
  wrap.dataset.module = 'arch';
  wrap.style.cssText = 'font:13px/1.4 -apple-system,system-ui,sans-serif;max-width:1100px;margin:20px auto 0;padding:0 16px;color:#222';
  wrap.innerHTML = `
    <div style="display:flex;align-items:baseline;gap:14px;flex-wrap:wrap">
      <h2 style="margin:0;font-size:19px;font-weight:600">How this page is wired</h2>
      <span style="opacity:.65">live: the boxes read the wisp's real modules, the dots are real traffic</span>
      <button style="margin-left:auto;font:inherit;padding:3px 10px">throw a test error</button>
    </div>
    <div class="legend" style="display:flex;gap:16px;margin:6px 0 2px;opacity:.85"></div>`;
  for (const [k, label] of [['code', 'code from the agent'], ['message', 'message from a tab'], ['state', 'agent writes into the page'], ['error', 'error (skips the backbone)']]) {
    const s = document.createElement('span');
    s.innerHTML = `<span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${COLORS[k]};margin-right:5px"></span>${label}`;
    wrap.querySelector('.legend').append(s);
  }
  const svg = S('svg', { viewBox: '0 0 1000 500', style: 'width:100%;height:auto;font-family:-apple-system,system-ui,sans-serif' });
  wrap.append(svg);
  if (ctx.handoff?.el) ctx.handoff.el.replaceWith(wrap);
  else document.body.prepend(wrap);

  const defs = S('defs', {}, svg);
  const marker = S('marker', { id: 'arr', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, defs);
  S('path', { d: 'M0,0 L10,5 L0,10 z', fill: '#999' }, marker);

  const stat = S('g', {}, svg);
  const dyn = S('g', {}, svg);
  const layer = S('g', {}, svg);
  const line = (d, attrs = {}) => S('path', { d, fill: 'none', stroke: '#999', 'stroke-width': 1.5, ...attrs }, stat);

  // agent
  box(stat, 20, 180, 200, 140, { fill: '#fff8e6', stroke: '#c99a2e' });
  T(stat, 36, 206, 'agent', { 'font-weight': 600, 'font-size': 15 });
  T(stat, 36, 228, 'Claude in a harness chat,', { 'font-size': 12 });
  T(stat, 36, 244, 'outside the UI', { 'font-size': 12 });
  T(stat, 36, 272, 'hands: mist CLI → API', { 'font-size': 12, fill: '#555' });
  T(stat, 36, 290, 'senses: woken per batch', { 'font-size': 12, fill: '#555' });

  // host
  S('rect', { x: 290, y: 22, width: 370, height: 466, rx: 12, fill: 'none', stroke: '#bbb', 'stroke-dasharray': '6 4' }, stat);
  T(stat, 306, 44, 'host · Node on the VM · fixed code', { 'font-weight': 600, 'font-size': 13, fill: '#555' });
  box(stat, 310, 74, 150, 64); T(stat, 322, 98, 'agent API', { 'font-weight': 600 }); T(stat, 322, 118, 'push · eval · state', { 'font-size': 12, fill: '#555' });
  box(stat, 310, 170, 150, 64); T(stat, 322, 194, 'event log', { 'font-weight': 600 }); T(stat, 322, 214, 'batches → notify', { 'font-size': 12, fill: '#555' });
  box(stat, 490, 74, 150, 160); T(stat, 502, 98, 'sockets', { 'font-weight': 600 });
  ['one per tab', 'heartbeats', 'invite links,', 'cookies'].forEach((s, i) => T(stat, 502, 120 + i * 18, s, { 'font-size': 12, fill: '#555' }));

  // paths (drawn once, reused by pulses)
  const P = {
    hands: line('M220,230 C265,230 265,106 310,106', { 'marker-end': 'url(#arr)' }),
    senses: line('M310,202 C265,202 265,270 220,270', { 'marker-end': 'url(#arr)' }),
    apiSock: line('M460,106 L490,106', { 'marker-end': 'url(#arr)' }),
    sockBb: line('M565,234 L565,300', { 'marker-end': 'url(#arr)' }),
    bbLog: line('M385,300 L385,234', { 'marker-end': 'url(#arr)' }),
    errBypass: line('M490,202 L460,202', { stroke: COLORS.error, 'stroke-dasharray': '4 3', 'marker-end': 'url(#arr)' }),
  };
  T(stat, 574, 272, 'postMessage', { 'font-size': 11, fill: '#777' });
  T(stat, 228, 156, 'mist → /api', { 'font-size': 11, fill: '#777' });
  T(stat, 228, 342, 'notify command', { 'font-size': 11, fill: '#777' });

  let arch = ctx.handoff?.arch ?? { backbone: [], endpoints: [] };
  let epPaths = new Map();

  function drawDynamic() {
    dyn.replaceChildren();
    epPaths = new Map();
    // backbone
    box(dyn, 310, 300, 330, 170);
    S('rect', { x: 310, y: 300, width: 330, height: 26, rx: 8, fill: '#eee', stroke: '#888' }, dyn);
    T(dyn, 322, 318, 'backbone wrapper · worker thread · fixed', { 'font-size': 12, fill: '#555' });
    let x = 322;
    for (const m of arch.backbone) x += chip(dyn, x, 340, m) + 6;
    if (!arch.backbone.length) T(dyn, 322, 355, '(no modules)', { 'font-size': 12, fill: '#999' });
    T(dyn, 322, 400, 'shared state · gets every tab message', { 'font-size': 12, fill: '#555' });
    T(dyn, 322, 418, 'decides what wakes the agent', { 'font-size': 12, fill: '#555' });
    T(dyn, 322, 450, 'blue = swappable by the agent', { 'font-size': 11, fill: '#1a4fa0' });

    const eps = [...arch.endpoints].sort((a, b) => (b.id === ctx.endpoint.id) - (a.id === ctx.endpoint.id) || b.connected - a.connected).slice(0, 3);
    eps.forEach((e, i) => {
      const y = 40 + i * 150;
      const mine = e.id === ctx.endpoint.id;
      box(dyn, 720, y, 260, 130, { stroke: mine ? '#2a6fdb' : '#888', 'stroke-width': mine ? 2 : 1, opacity: e.connected ? 1 : 0.5 });
      S('rect', { x: 720, y, width: 260, height: 26, rx: 8, fill: '#eee', stroke: mine ? '#2a6fdb' : '#888' }, dyn);
      T(dyn, 732, y + 18, 'tab wrapper · fixed', { 'font-size': 12, fill: '#555' });
      T(dyn, 732, y + 48, `${e.name ?? 'someone'}${mine ? ' (this tab)' : ''}`, { 'font-weight': 600 });
      T(dyn, 968, y + 48, `${e.id}${e.connected ? '' : ' · offline'}`, { 'font-size': 11, fill: '#777', 'text-anchor': 'end' });
      let cx = 732;
      let cy = y + 64;
      for (const m of e.modules) {
        const w = 14 + m.length * 7.2;
        if (cx + w > 970) { cx = 732; cy += 28; }
        cx += chip(dyn, cx, cy, m) + 6;
      }
      if (!e.modules.length) T(dyn, 732, y + 80, '(empty)', { 'font-size': 12, fill: '#999' });
      epPaths.set(e.id, S('path', { d: `M640,154 C680,154 680,${y + 65} 720,${y + 65}`, fill: 'none', stroke: '#999', 'stroke-width': 1.5, 'marker-end': 'url(#arr)' }, dyn));
    });
    if (arch.endpoints.length > 3) T(dyn, 850, 495, `+${arch.endpoints.length - 3} more tabs`, { 'font-size': 11, fill: '#777', 'text-anchor': 'middle' });
  }

  function pulse(kind, segs) {
    segs = segs.filter((s) => s.path?.isConnected);
    if (!segs.length) return;
    const dot = S('circle', { r: 6, fill: COLORS[kind], opacity: 0.95 }, layer);
    let i = 0;
    let t0 = null;
    const step = (now) => {
      if (!dot.isConnected) return;
      const { path, rev } = segs[i];
      const len = path.getTotalLength();
      t0 ??= now;
      const d = Math.min((now - t0) * 0.45, len);
      const p = path.getPointAtLength(rev ? len - d : d);
      dot.setAttribute('cx', p.x);
      dot.setAttribute('cy', p.y);
      if (d >= len) {
        i++;
        t0 = null;
        if (i >= segs.length) { dot.remove(); return; }
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  const toMe = () => epPaths.get(ctx.endpoint.id);

  // Code arriving in this tab shows up as a new module version in the relay's snapshots.
  let mine = null;
  ctx.on((data) => {
    if (data.arch) {
      arch = data.arch;
      drawDynamic();
      const now = arch.endpoints.find((e) => e.id === ctx.endpoint.id)?.modules ?? [];
      if (mine && now.some((m) => !mine.includes(m))) pulse('code', [{ path: P.hands }, { path: P.apiSock }, { path: toMe() }]);
      mine = now;
    }
    if (data.pulse?.kind === 'message') {
      pulse('message', [{ path: epPaths.get(data.pulse.from), rev: true }, { path: P.sockBb }, { path: P.bbLog }, { path: P.senses }]);
    }
  });

  // With the store module loaded, the agent's replies (written into the store) show as pulses.
  const { store } = globalThis;
  if (store) {
    let seen = store.state.notes?.length ?? 0;
    ctx.cleanup(store.watch(() => {
      const notes = store.state.notes ?? [];
      if (notes.length > seen && notes.at(-1).from === 'agent') pulse('state', [{ path: P.hands }, { path: P.apiSock }, { path: toMe() }]);
      seen = notes.length;
    }));
  }

  const onError = () => pulse('error', [{ path: toMe(), rev: true }, { path: P.errBypass }, { path: P.senses }]);
  ctx.listen(window, 'error', onError);
  ctx.listen(window, 'unhandledrejection', onError);
  ctx.listen(wrap.querySelector('button'), 'click', () => {
    setTimeout(() => { throw new Error('test error from the architecture view'); });
  });

  drawDynamic();
  ctx.send({ want: 'arch' });
  return (why) => (why === 'swap' ? { el: wrap, arch } : wrap.remove());
}

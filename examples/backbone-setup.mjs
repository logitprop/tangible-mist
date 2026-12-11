// Fills every new tab of a wisp at once, without waking the agent: it gets the newest
// version of every module the wisp's open tabs run (all tabs, if none is open), in the
// order of the most up-to-date one.
export default function mount(ctx) {
  ctx.onJoin((joined) => {
    if (!joined.isNew) return;
    const filled = ctx.endpoints().filter((e) => e.id !== joined.id && e.modules.length);
    // Tabs open now are the best guide; long-closed ones may run modules since removed.
    const others = filled.some((e) => e.connected) ? filled.filter((e) => e.connected) : filled;
    if (!others.length) return;
    const newest = new Map();
    for (const e of others) for (const m of e.modules) newest.set(m.name, Math.max(newest.get(m.name) ?? 0, m.version));
    const score = (e) => e.modules.reduce((n, m) => n + m.version, 0);
    const order = others.reduce((a, b) => (score(b) > score(a) ? b : a)).modules.map((m) => m.name);
    for (const name of newest.keys()) if (!order.includes(name)) order.push(name);
    for (const name of order) ctx.push(joined.id, name, ctx.code(name, newest.get(name)));
  });
}

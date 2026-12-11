// Forwards what tabs say to the agent, and shares the wisp's layout (which tabs, which
// module versions) with every tab: on joins and leaves, on change, and on request.
export default function mount(ctx) {
  const me = `${ctx.module.name}@${ctx.module.version}`;
  const snapshot = () => ({
    backbone: [me],
    endpoints: ctx.endpoints().map((e) => ({
      id: e.id, name: e.identity?.name ?? null, connected: e.connected,
      modules: e.modules.map((m) => `${m.name}@${m.version}`),
    })),
  });
  let last = '';
  const share = (force) => {
    const s = snapshot();
    const key = JSON.stringify(s);
    if (!force && key === last) return;
    last = key;
    ctx.broadcast({ arch: s });
  };
  ctx.onJoin(() => share(true));
  ctx.onLeave(() => share(true));
  const t = setInterval(() => share(false), 500);
  ctx.cleanup(() => clearInterval(t));
  ctx.onMessage((data, from) => {
    if (data?.want === 'arch') {
      ctx.send(from.endpoint, { arch: snapshot() }, from.module);
      return;
    }
    ctx.broadcast({ pulse: { kind: 'message', from: from.endpoint } });
    ctx.notify(`${from.identity?.name ?? from.endpoint} via ${from.module}`, data);
  });
  share(true);
}

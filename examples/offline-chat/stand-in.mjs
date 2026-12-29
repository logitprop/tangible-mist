// The chat's stand-in (docs/stand-in.md). Installed with: mist push <wisp> stand-in chat stand-in.mjs
// It keeps what passes, opens the wisp from that at once, and holds on to what the person says
// until the backbone has it.
export default async function mount(ctx) {
  const show = async () => ctx.toBoard({
    list: (await ctx.store.get('list')) ?? [],
    waiting: (await ctx.waiting()).map((m) => ({ id: m.id, text: m.data.say, at: m.at })),
  });

  // Handlers first, before anything is awaited: what comes in between would pass by.
  ctx.onCode((modules) => ctx.store.set('code', modules));
  ctx.onIn(async (data) => {
    if (data.list) await ctx.store.set('list', data.list);
    if (data.add) {
      const list = (await ctx.store.get('list')) ?? [];
      await ctx.store.set('list', [...list.filter((m) => m.id !== data.add.id), data.add].slice(-200));
    }
    if (!data.list && !data.add) return;
    await show();
    return false;
  });
  ctx.onOut(async (data) => {
    if (typeof data.say === 'string') {
      await ctx.toBackbone({ say: data.say, at: Date.now() });
      await show();
      return false;
    }
    // The board asks for the messages: from here at once. While the backbone is there, the
    // question goes on, too, and its answer replaces this one.
    if (data.load) {
      await show();
      if (ctx.here !== 'yes') return false;
    }
  });
  ctx.onTaken(show);
  ctx.onHere((here) => { if (here === 'yes') show(); });

  const code = await ctx.store.get('code');
  if (code?.length) await ctx.run(code);
}

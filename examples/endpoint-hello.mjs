export default function mount(ctx) {
  ctx.state.notes ??= [];
  const el = document.createElement('div');
  el.style.cssText = 'font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:34rem;margin:28px auto 40px;padding:0 1rem';
  el.innerHTML = `
    <h2 style="font-weight:600;margin:0 0 .3em">Hi ${ctx.endpoint.identity?.name ?? 'there'}</h2>
    <p style="margin:0 0 1em;opacity:.7">Whatever you type here reaches the agent as an event; its answers appear below.</p>
    <form><input name="q" autocomplete="off" placeholder="say something to the agent"
      style="font:inherit;width:100%;box-sizing:border-box;padding:.5em .7em;border:1px solid #bbb;border-radius:6px"></form>
    <ul style="list-style:none;padding:0;margin:1em 0 0"></ul>`;
  const form = el.querySelector('form');
  const list = el.querySelector('ul');
  ctx.listen(form, 'submit', (e) => {
    e.preventDefault();
    const text = form.q.value.trim();
    if (!text) return;
    ctx.state.notes.push({ from: 'you', text });
    ctx.send({ say: text });
    form.q.value = '';
  });
  const render = () => {
    list.replaceChildren(...ctx.state.notes.map((n) => {
      const li = document.createElement('li');
      li.style.cssText = `margin:.35em 0;${n.from === 'agent' ? 'color:#2a6fdb' : ''}`;
      li.textContent = `${n.from === 'agent' ? 'agent' : 'you'}: ${n.text}`;
      return li;
    }));
  };
  ctx.watch(render);
  render();
  ctx.root.append(el);
  form.q.focus();
}

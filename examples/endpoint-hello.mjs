// A chat with the agent, as a tree: reply to any message to branch from it.
// Needs the store module (endpoint-store.mjs) loaded first.
export default function mount(ctx) {
  const { store } = globalThis;
  if (!store) throw new Error('the hello module needs the store module pushed before it');
  const notes = (store.state.notes ??= []);
  const newId = () => `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  // A swap hands over the drafts, the open reply box and the cursor, so typing survives it.
  let openReply = ctx.handoff?.openReply ?? null;
  const drafts = ctx.handoff?.drafts ?? new Map();

  const el = document.createElement('div');
  el.dataset.module = 'hello';
  el.style.cssText = 'font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:46rem;margin:28px auto 80px;padding:0 1rem';
  el.innerHTML = `<h2 style="font-weight:600;margin:0 0 .2em">Talk to the agent</h2>
    <p style="margin:0 0 1em;opacity:.65">Reply to any message to branch from it. Everything you send reaches the agent as an event.</p>
    <div class="tree"></div>`;
  const tree = el.querySelector('.tree');

  const say = (text, parent) => {
    const id = newId();
    const p = parent && notes.find((n) => n.id === parent);
    notes.push({ id, parent, from: 'you', text, at: Date.now() });
    ctx.send({ say: text, id, replyTo: parent ?? null, replyToText: p ? p.text.slice(0, 100) : undefined });
  };

  const input = (key, placeholder, onSubmit) => {
    const f = document.createElement('form');
    f.style.cssText = 'margin:.4em 0 .6em';
    const i = document.createElement('input');
    i.dataset.key = key;
    i.autocomplete = 'off';
    i.placeholder = placeholder;
    i.style.cssText = 'font:inherit;width:100%;box-sizing:border-box;padding:.45em .7em;border:1px solid #bbb;border-radius:6px';
    i.value = drafts.get(key) ?? '';
    i.addEventListener('input', () => drafts.set(key, i.value));
    i.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && key !== 'root') { openReply = null; drafts.delete(key); render(); }
    });
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      const t = i.value.trim();
      if (!t) return;
      drafts.delete(key);
      onSubmit(t);
    });
    f.append(i);
    return f;
  };

  const node = (n, kids) => {
    const wrap = document.createElement('div');
    const row = document.createElement('div');
    row.style.cssText = 'padding:.22em 0';
    const agent = n.from === 'agent';
    const who = document.createElement('span');
    who.textContent = agent ? 'agent' : 'you';
    who.style.cssText = `font-weight:600;margin-right:.5em;${agent ? 'color:#2a6fdb' : ''}`;
    const text = document.createElement('span');
    text.textContent = n.text;
    if (agent) text.style.color = '#2a6fdb';
    const r = document.createElement('a');
    r.textContent = 'reply';
    r.href = '#';
    r.style.cssText = 'margin-left:.6em;font-size:.82em;opacity:.55;color:inherit';
    r.addEventListener('click', (e) => {
      e.preventDefault();
      openReply = openReply === n.id ? null : n.id;
      render();
      tree.querySelector(`input[data-key="${CSS.escape(n.id)}"]`)?.focus();
    });
    row.append(who, text, r);
    wrap.append(row);
    const box = document.createElement('div');
    box.style.cssText = 'margin-left:1.1em;padding-left:.8em;border-left:2px solid #ddd';
    for (const c of kids(n.id)) box.append(node(c, kids));
    if (openReply === n.id) box.append(input(n.id, 'reply… (Esc closes)', (t) => { openReply = null; say(t, n.id); }));
    if (box.childNodes.length) wrap.append(box);
    return wrap;
  };

  const render = () => {
    const a = document.activeElement;
    const active = tree.contains(a) ? a.dataset.key : null;
    const sel = active ? [a.selectionStart, a.selectionEnd] : null;
    const ids = new Set(notes.map((n) => n.id));
    const byParent = new Map();
    for (const n of notes) {
      const k = n.parent && ids.has(n.parent) ? n.parent : null;
      if (!byParent.has(k)) byParent.set(k, []);
      byParent.get(k).push(n);
    }
    const kids = (id) => byParent.get(id) ?? [];
    tree.replaceChildren(...kids(null).map((n) => node(n, kids)), input('root', 'start a new thread', (t) => say(t, null)));
    if (active) {
      const i = tree.querySelector(`input[data-key="${CSS.escape(active)}"]`);
      if (i) { i.focus(); i.setSelectionRange(...sel); }
    }
  };

  ctx.cleanup(store.watch(render));
  render();
  if (ctx.handoff?.el) ctx.handoff.el.replaceWith(el);
  else document.body.append(el);
  const f = ctx.handoff?.focus;
  if (f) {
    const i = tree.querySelector(`input[data-key="${CSS.escape(f.key)}"]`);
    if (i) { i.focus(); i.setSelectionRange(f.start, f.end); }
  }
  return (why) => {
    if (why !== 'swap') return el.remove();
    const a = document.activeElement;
    const focus = tree.contains(a) ? { key: a.dataset.key, start: a.selectionStart, end: a.selectionEnd } : null;
    return { el, drafts, openReply, focus };
  };
}

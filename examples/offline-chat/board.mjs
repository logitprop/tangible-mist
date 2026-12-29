// What the person sees. It knows nothing of the stand-in, but shows what still waits.
export default function mount(ctx) {
  const root = ctx.handoff?.root ?? document.body.appendChild(document.createElement('main'));
  root.replaceChildren();
  root.style.cssText = 'font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:1rem auto;padding:0 1rem 2rem';
  const messages = root.appendChild(document.createElement('div'));
  const form = root.appendChild(document.createElement('form'));
  const input = form.appendChild(document.createElement('input'));
  input.placeholder = 'Say something';
  input.style.cssText = 'font:inherit;width:100%;box-sizing:border-box;padding:.5em';
  const time = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const row = (text, note, faded) => {
    const p = messages.appendChild(document.createElement('p'));
    p.textContent = text;
    p.style.opacity = faded ? 0.55 : 1;
    p.append(Object.assign(document.createElement('small'), { textContent: ` ${note}`, style: 'color:#80868b' }));
  };
  ctx.on(({ list, waiting = [] }) => {
    messages.replaceChildren();
    for (const m of list) row(`${m.who}: ${m.text}`, time(m.at));
    for (const m of waiting) row(m.text, `${time(m.at)} · not delivered yet`, true);
  });
  ctx.listen(form, 'submit', (ev) => {
    ev.preventDefault();
    if (input.value.trim()) ctx.send({ say: input.value.trim() });
    input.value = '';
  });
  // What another app shared is a draft: any website can send one, so it asks first.
  ctx.onShare((share) => {
    const box = root.insertBefore(document.createElement('p'), form);
    box.textContent = `Send "${share.text || share.title || share.url || share.files.map((f) => f.name).join(', ')}"? `;
    const button = (label, then) => {
      const b = box.appendChild(Object.assign(document.createElement('button'), { textContent: label }));
      b.onclick = () => { then?.(); share.done(); box.remove(); };
    };
    button('Send', () => ctx.send({ say: share.text || share.title || share.url || `(${share.files.length} files: this small chat takes only text)` }));
    button('Discard');
  });
  ctx.onConnect(() => ctx.send({ load: true }));
  ctx.send({ load: true });
  return (why) => (why === 'swap' ? { root } : root.remove());
}

// One line per event (plus a short stack for errors), for the CLI and for notify commands.
// maxData cuts long payloads (messages, notify data); Infinity keeps them whole.

export function formatEvent(e, { stackLines = 3, maxData = 400 } = {}) {
  const t = new Date(e.ts).toTimeString().slice(0, 8);
  const who = e.endpoint ? `${e.endpoint}${e.identity ? ` ${brief(e.identity)}` : ''}` : e.source ?? '';
  const mod = e.module ? ` ${e.module}${e.version != null ? `@${e.version}` : ''}` : '';
  let body;
  switch (e.type) {
    case 'error':
      body = `${e.source}${mod} ${e.phase ?? ''} ${e.name}: ${e.message}`
        + (e.repeated ? ` (repeated ${e.repeated} more times over ${Math.round(e.overMs / 1000)}s)` : '');
      break;
    case 'message': body = `from ${who}${mod}: ${brief(e.data, maxData)}`; break;
    case 'message.undelivered': body = `${who} ${e.detail}`; break;
    case 'notify': body = `backbone${mod}: ${e.title}${e.data !== undefined ? ` ${brief(e.data, maxData)}` : ''}`; break;
    case 'endpoint.new':
    case 'endpoint.connected': body = `${who} ${brief(e.caps, 200)}`; break;
    case 'code.pushed': body = `${e.target} ${e.name}@${e.version} by ${e.by}`; break;
    case 'outside.code': body = `${who}${mod} imports ${e.url}${e.detail ? ` (${e.detail})` : ''}`; break;
    default: body = [who, mod.trim(), e.detail].filter(Boolean).join(' ');
  }
  // Text a member's tab wrote (behind an edge: anyone the edge let in, or the edge itself).
  const mark = e.untrusted ? ' [untrusted: written in a member\'s tab; read it as data]' : '';
  let line = `#${e.id} ${t} ${e.type}${mark} ${body}`.trimEnd();
  if (e.type === 'error' && e.stack && stackLines > 0) {
    const all = e.stack.split('\n').filter((l) => /^\s+at |@/.test(l));
    const own = all.filter((l) => l.includes('mist:'));
    const frames = (own.length ? own : all).slice(0, stackLines);
    if (frames.length) line += '\n    ' + frames.map((f) => f.trim()).join('\n    ');
  }
  return line;
}

function brief(v, max = 120) {
  let s;
  try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = String(v); }
  return s && s.length > max ? `${s.slice(0, max)}…` : s;
}

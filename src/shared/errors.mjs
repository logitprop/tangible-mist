// Error reporting shared by the endpoint wrapper and the backbone runtime.
// The first occurrence of an error goes out at once. Identical errors arriving within
// windowMs of the previous one are counted, and one summary goes out once they stop.

export function createErrorReporter(send, { windowMs = 2000 } = {}) {
  const bursts = new Map();
  const end = (key) => {
    const b = bursts.get(key);
    bursts.delete(key);
    if (b.count > 0) send({ ...b.sample, repeated: b.count, overMs: Date.now() - b.first });
  };
  return (info) => {
    const key = [info.source, info.target, info.module, info.message, info.frame].join('\u0000');
    const b = bursts.get(key);
    if (b) {
      b.count++;
      clearTimeout(b.timer);
      b.timer = setTimeout(() => end(key), windowMs);
      return;
    }
    send(info);
    bursts.set(key, { count: 0, first: Date.now(), sample: info, timer: setTimeout(() => end(key), windowMs) });
  };
}

export function describeError(err) {
  if (err instanceof Error || (err && typeof err === 'object' && 'message' in err && 'stack' in err)) {
    return { name: err.name ?? 'Error', message: String(err.message), stack: String(err.stack ?? '').slice(0, 4000) };
  }
  return { name: typeof err, message: safeString(err), stack: '' };
}

function safeString(v) {
  try { return typeof v === 'string' ? v : JSON.stringify(v) ?? String(v); } catch { return String(v); }
}

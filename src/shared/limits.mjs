// Caps on what a tab may put in front of the agent. A tab's error report is text written
// by whoever controls the tab, so it is cut to sizes no real report needs.
const TEXT = { source: 40, target: 64, module: 100, phase: 40, name: 200, message: 2000, stack: 8000, frame: 500 };
const NUMBERS = ['version', 'repeated', 'overMs'];

export function capError(m) {
  const out = {};
  for (const [k, max] of Object.entries(TEXT)) if (m?.[k] != null) out[k] = String(m[k]).slice(0, max);
  for (const k of NUMBERS) if (Number.isFinite(m?.[k])) out[k] = m[k];
  return out;
}

// What a tab says of a script it loaded from another site; null if that makes no sense.
export function capOutside(m) {
  const url = String(m?.url ?? '').slice(0, 500);
  if (!/^https?:/.test(url) || !URL.canParse(url)) return null;
  return {
    url,
    site: new URL(url).origin,
    ...(m.module != null ? { module: String(m.module).slice(0, TEXT.module) } : {}),
    ...(Number.isFinite(m.version) ? { version: m.version } : {}),
  };
}

// A token bucket: take(n) is false once more than `perSecond` (with bursts up to `burst`)
// have been taken.
export function bucket(perSecond, burst) {
  let level = burst;
  let at = Date.now();
  return {
    take(n = 1) {
      const now = Date.now();
      level = Math.min(burst, level + ((now - at) / 1000) * perSecond);
      at = now;
      if (level < n) return false;
      level -= n;
      return true;
    },
  };
}

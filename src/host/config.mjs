import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const port = Number(process.env.MIST_PORT ?? 5281);
// 'public' is for a host the open internet reaches: it turns on every hardening below.
const strict = (process.env.MIST_PROFILE ?? 'tailnet') === 'public';
const apiPort = process.env.MIST_API_PORT ? Number(process.env.MIST_API_PORT) : null;
const rate = (process.env.MIST_RATE ?? (strict ? '40,200' : '')).split(',').map(Number);

export const config = {
  stateDir: process.env.MIST_STATE ?? fileURLToPath(new URL('../../var/', import.meta.url)),
  port,
  bind: process.env.MIST_BIND ?? '127.0.0.1',
  publicUrl: (process.env.MIST_PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/$/, ''),
  apiUrl: (process.env.MIST_URL ?? `http://127.0.0.1:${apiPort ?? port}`).replace(/\/$/, ''),
  strict,
  // With an API port, the agent API listens only there, on loopback, and the browser port
  // (the one a tunnel exposes) has no /api at all.
  apiPort,
  apiBind: process.env.MIST_API_BIND ?? '127.0.0.1',
  sessionDays: Number(process.env.MIST_SESSION_DAYS ?? (strict ? 90 : 365)),
  maxMessage: Number(process.env.MIST_MAX_MESSAGE ?? 8 * 1024 * 1024),
  rate: rate.length === 2 && rate.every((n) => n > 0) ? { perSecond: rate[0], burst: rate[1] } : null,
  csp: process.env.MIST_CSP ?? (strict
    ? "default-src 'self'; script-src 'self' blob: 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
      + "connect-src 'self'; font-src 'self'; object-src 'none'; worker-src 'self' blob:; manifest-src 'self'; "
      + "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    : null),
  // Who may show a wisp in a frame: the wisp itself, and pages on this machine's loopback
  // (an agent harness's viewer, for one). Anything else could frame a joined wisp and
  // steer clicks into it.
  frameAncestors: process.env.MIST_FRAME_ANCESTORS ?? (strict ? "'none'" : "'self' http://127.0.0.1:* http://localhost:*"),
  // The host POSTs to whatever push endpoint a browser hands it; only these push services
  // may receive, or a guest could aim the host at addresses inside its network.
  pushHosts: (process.env.MIST_PUSH_HOSTS ?? 'push.apple.com,googleapis.com,push.services.mozilla.com,notify.windows.com')
    .split(',').map((h) => h.trim()).filter(Boolean),
};

export function agentToken({ create = false } = {}) {
  const file = join(config.stateDir, 'agent-token');
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code !== 'ENOENT' || !create) throw err;
  }
  mkdirSync(config.stateDir, { recursive: true });
  const token = randomBytes(32).toString('base64url');
  writeFileSync(file, token + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

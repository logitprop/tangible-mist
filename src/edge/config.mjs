// The edge's settings, all from the environment. One edge serves one wisp.
import { PUBLIC_CSP, epochOf } from '../shared/web.mjs';

const env = process.env;
const pair = (s) => {
  const v = String(s).split(',').map(Number);
  return v.length === 2 && v.every((n) => n > 0) ? { perSecond: v[0], burst: v[1] } : null;
};

export const edgeConfig = {
  wisp: env.MIST_EDGE_WISP ?? null,
  stateDir: env.MIST_STATE ?? new URL('../../var-edge/', import.meta.url).pathname,
  port: Number(env.MIST_PORT ?? 5285),
  bind: env.MIST_BIND ?? '127.0.0.1',
  linkPort: Number(env.MIST_LINK_PORT ?? 5287),
  linkBind: env.MIST_LINK_BIND ?? '127.0.0.1',
  publicUrl: env.MIST_PUBLIC_URL ? new URL(env.MIST_PUBLIC_URL).origin : null,
  coreKey: env.MIST_CORE_KEY ?? null,
  // Shown, as text, only on signed-in connections while the core is away.
  away: env.MIST_AWAY_MESSAGE ?? 'Offline for now. What you send is kept and delivered when it is back.',
  gate: env.MIST_GATE_ISSUER && env.MIST_GATE_AUD
    ? { issuer: env.MIST_GATE_ISSUER, audience: env.MIST_GATE_AUD, header: (env.MIST_GATE_HEADER ?? 'cf-access-jwt-assertion').toLowerCase() }
    : null,
  // Who may frame the pages of a session made from a --framed invite (an agent harness's
  // viewer, say). Unset: nobody, whatever the invite says.
  frameAncestors: env.MIST_FRAME_ANCESTORS || null,
  // Behind a proxy every request comes from the proxy; it names the client in a header,
  // and the last entry is the one it wrote itself.
  clientIpHeader: env.MIST_CLIENT_IP_HEADER?.toLowerCase() ?? null,
  sessionDays: Number(env.MIST_SESSION_DAYS ?? 90),
  maxInviteDays: 7,
  maxMessage: Number(env.MIST_MAX_MESSAGE ?? 8 * 1024 * 1024),
  rate: pair(env.MIST_RATE ?? '40,200'),
  joinRate: { perIp: pair(env.MIST_JOIN_RATE ?? '0.1,5'), all: pair('0.05,30') },
  queueBytes: Number(env.MIST_QUEUE_BYTES ?? 16 * 1024 * 1024),
  queueEntries: 20000,
  csp: env.MIST_CSP ?? PUBLIC_CSP,
  epoch: epochOf(env.MIST_EPOCH),
};

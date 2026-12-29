#!/usr/bin/env node
// The agent's hands: a thin client for the host's /api.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config, agentToken } from '../src/host/config.mjs';
import { formatEvent } from '../src/host/format.mjs';

const USAGE = `mist — tangible mist: drive a live UI from an agent

  mist serve                                 run the host
  mist wisps                                  list wisps
  mist wisp <wisp> [--notify <sh>]             create a wisp; <sh> is run with each batch of events on stdin
  mist notify <wisp> <sh>|off                 change how the agent is woken
  mist delete <wisp>                          close a wisp and delete everything in it
  mist app <wisp> [--name <n>] [--color <css>] [--icon <file.svg>] [--share <kinds>|off]
                                             how the wisp looks when installed as an app; --share
                                             application/pdf,image/* puts it into Android's share
                                             sheet for these files (needs a stand-in)
  mist invite <wisp> [--name <n>] [--identity <json>] [--ttl <s|m|h|d>] [--framed]
                                             single-use join link (--framed: behind an edge, a
                                             session that may live in a frame, see docs/edge.md)
  mist ls <wisp>                              backbone and endpoints, with module versions and status
  mist push <wisp> <target> <module> [file]   install or hot-swap a module (code from file or stdin)
  mist rm <wisp> <target> <module>            unmount and remove a module
  mist push <wisp> stand-in <module> [file] [--days <n>]
                                             the module that answers on each device while the
                                             backbone is away; its copy there goes after n days
                                             without contact (30). docs/stand-in.md
  mist forget <wisp> <endpoint>              drop an offline endpoint the wisp still remembers
  mist sessions <wisp>                       who is signed in, on which devices
  mist revoke <wisp> <session|endpoint>      sign a device out for good
  mist code <wisp> <target> <module> [--version <n>]
                                             print a module's code (any earlier version too)
  mist eval <wisp> <target> [code]            run code there once (ctx in scope), print the result
  mist restart <wisp> <target>                restart the backbone, or reload an endpoint
  mist events <wisp> [--since <id>] [--wait <s>] [--json]
  mist pull <wisp> [--cursor <file>]         for a harness that polls: prints the waking events
                                             since the last pull and exits 0, or exits 1 if none

  A wisp the open internet reaches gets an edge (docs/edge.md):
  mist edge                                  run an edge (MIST_EDGE_WISP, MIST_PUBLIC_URL, MIST_CORE_KEY, ...)
  mist edge-key [--show]                     print this edge's public key (made on first use;
                                             --show only reads it, and fails if there is none)
  mist core-key                              print the host's public key, for an edge's MIST_CORE_KEY
  mist link <wisp> <ws(s)://edge/link> --key <edge key> --public-url <url> [--gate-keys <url>]
  mist link <wisp> off                       serve the wisp's browsers through that edge, or stop
  mist notice <wisp> <name>[,<name>]|off     who is told by push when a new device signs in

  <target> is "backbone", an endpoint id, "all" (every endpoint the wisp knows), or for
  push, rm and code "stand-in".
  Environment: MIST_URL (default ${config.apiUrl}), MIST_STATE (default ${config.stateDir})`;

const [cmd, ...rest] = process.argv.slice(2);
const { args, flags } = parse(rest);

try {
  await main();
} catch (err) {
  console.error(`mist: ${err.message}`);
  process.exit(1);
}

async function main() {
  switch (cmd) {
    case 'serve': {
      const { startServer } = await import('../src/host/server.mjs');
      startServer();
      return;
    }
    case 'edge': {
      const { startEdge } = await import('../src/edge/edge.mjs');
      startEdge();
      return;
    }
    case 'edge-key': {
      const { edgeKey } = await import('../src/edge/edge.mjs');
      console.log(edgeKey({ create: !flags.show }).publicKey);
      return;
    }
    case 'core-key': return console.log((await call('GET', '/api/core-key')).key);
    case 'link': {
      const w = need(0, 'wisp');
      const url = need(1, 'edge link URL, or off');
      const edge = url === 'off' ? null : { url, key: flags.key, publicUrl: flags['public-url'], ...(flags['gate-keys'] ? { gateJwks: flags['gate-keys'] } : {}) };
      const r = await call('PATCH', `/api/wisps/${enc(w)}`, { edge });
      return print({ id: r.id, edge: r.edge ?? null });
    }
    case 'notice': {
      const v = need(1, 'names, or off');
      const r = await call('PATCH', `/api/wisps/${enc(need(0, 'wisp'))}`, { noticeTo: v === 'off' ? [] : v.split(',').map((n) => n.trim()).filter(Boolean) });
      return print({ id: r.id, noticeTo: r.noticeTo ?? [] });
    }
    case 'wisps': return print(await call('GET', '/api/wisps'));
    case 'wisp': return print(await call('POST', '/api/wisps', { id: need(0, 'wisp'), notify: flags.notify ?? null }));
    case 'app': {
      const app = {};
      if (flags.name) app.name = flags.name;
      if (flags.color) app.color = flags.color;
      if (flags.icon) app.icon = readFileSync(flags.icon, 'utf8');
      if (flags.share) app.share = flags.share === 'off' ? [] : flags.share.split(',').map((k) => k.trim()).filter(Boolean);
      const r = await call('PATCH', `/api/wisps/${enc(need(0, 'wisp'))}`, { app });
      return print({ id: r.id, app: Object.keys(app) });
    }
    case 'delete': return print(await call('DELETE', `/api/wisps/${enc(need(0, 'wisp'))}`));
    case 'notify': {
      const v = need(1, 'command or off');
      return print(await call('PATCH', `/api/wisps/${enc(need(0, 'wisp'))}`, { notify: v === 'off' ? null : v }));
    }
    case 'invite': {
      const identity = flags.identity ? JSON.parse(flags.identity) : flags.name ? { name: flags.name } : null;
      const r = await call('POST', `/api/wisps/${enc(need(0, 'wisp'))}/invites`, { identity, ttlSeconds: seconds(flags.ttl ?? '7d'), framed: Boolean(flags.framed) });
      console.log(r.url);
      return;
    }
    case 'ls': return printOverview(await call('GET', `/api/wisps/${enc(need(0, 'wisp'))}`));
    case 'push': {
      const code = args[3] && args[3] !== '-' ? readFileSync(args[3], 'utf8') : readFileSync(0, 'utf8');
      return print(await call('PUT', `${base()}/modules/${enc(need(2, 'module'))}${flags.days ? `?days=${enc(flags.days)}` : ''}`, code));
    }
    case 'sessions': return print(await call('GET', `/api/wisps/${enc(need(0, 'wisp'))}/sessions`));
    case 'revoke': return print(await call('DELETE', `/api/wisps/${enc(need(0, 'wisp'))}/sessions/${enc(need(1, 'session or endpoint'))}`));
    case 'forget': return print(await call('DELETE', `/api/wisps/${enc(need(0, 'wisp'))}/${enc(need(1, 'endpoint'))}`));
    case 'rm': return print(await call('DELETE', `${base()}/modules/${enc(need(2, 'module'))}`));
    case 'code': {
      const q = flags.version ? `?version=${enc(flags.version)}` : '';
      process.stdout.write(await call('GET', `${base()}/modules/${enc(need(2, 'module'))}${q}`, undefined, { raw: true }));
      return;
    }
    case 'eval': {
      const code = args[2] && args[2] !== '-' ? args[2] : readFileSync(0, 'utf8');
      const r = await call('POST', `${base()}/eval`, code);
      if (!r.ok) {
        console.error(`${r.error.name}: ${r.error.message}${r.error.stack ? `\n${r.error.stack}` : ''}`);
        process.exit(1);
      }
      return print(r.value);
    }
    case 'restart': return print(await call('POST', `${base()}/restart`));
    case 'events': {
      const q = new URLSearchParams();
      if (flags.since !== undefined) q.set('since', flags.since);
      if (flags.wait !== undefined) q.set('wait', flags.wait);
      const evs = await call('GET', `/api/wisps/${enc(need(0, 'wisp'))}/events?${q}`);
      if (flags.json) return print(evs);
      for (const e of evs) console.log(formatEvent(e, { stackLines: 8 }));
      return;
    }
    case 'pull': {
      // The wake for a host that can't call out: whoever polls this is woken by its output.
      const w = need(0, 'wisp');
      const file = flags.cursor ?? join(config.stateDir, `pull-${w}.cursor`);
      let since = null;
      try { since = Number(readFileSync(file, 'utf8')); } catch {}
      if (since === null || !Number.isFinite(since)) {
        writeFileSync(file, String((await call('GET', `/api/wisps/${enc(w)}`)).lastEvent));
        process.exit(1);
      }
      const evs = await call('GET', `/api/wisps/${enc(w)}/events?since=${since}`);
      if (evs.length) writeFileSync(file, String(evs.at(-1).id));
      const waking = evs.filter((e) => e.wake);
      if (!waking.length) process.exit(1);
      console.log(`Wisp ${w}, events #${evs[0].id}-#${evs.at(-1).id}.`);
      for (const e of evs) console.log(formatEvent(e, { maxData: Infinity }));
      console.log(`\nAs JSON: mist events ${w} --since ${since} --json`);
      return;
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(USAGE);
      return;
    default:
      throw new Error(`unknown command ${cmd}\n\n${USAGE}`);
  }
}

function base() {
  return `/api/wisps/${enc(need(0, 'wisp'))}/${enc(need(1, 'target'))}`;
}

async function call(method, path, body, { raw = false } = {}) {
  const headers = { authorization: `Bearer ${agentToken()}` };
  if (body !== undefined && typeof body !== 'string') headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(config.apiUrl + path, {
      method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`host not reachable at ${config.apiUrl} (${err.cause?.code ?? err.message}); start it with: mist serve`);
  }
  const t = await res.text();
  if (!res.ok) {
    let msg = t;
    try { msg = JSON.parse(t).error; } catch {}
    throw new Error(`${res.status} ${msg}`);
  }
  return raw ? t : JSON.parse(t);
}

function printOverview(h) {
  const mods = (ms) => ms.length
    ? ms.map((m) => `${m.name}@${m.version}${m.status && !m.status.ok ? ` FAILED(${m.status.phase})` : m.status ? '' : ' (not loaded yet)'}`).join(' ')
    : '(none)';
  console.log(`wisp ${h.id} · events up to #${h.lastEvent}, delivered to agent up to #${h.delivered} · notify: ${h.notify ?? 'off'}`);
  console.log(`backbone  ${h.backbone.running ? (h.backbone.responsive ? 'running' : 'UNRESPONSIVE') : 'NOT RUNNING'} · ${mods(h.backbone.modules)}`);
  if (h.standin) console.log(`stand-in  ${h.standin.name}@${h.standin.version} · kept on devices for ${h.standin.days} days without contact`);
  for (const e of h.endpoints) {
    const rest = [e.hidden && 'hidden', e.frozen && 'frozen', e.asleep && 'asleep'].filter(Boolean).join(', ');
    const state = e.connected ? (e.responsive ? `connected${rest ? ` (${rest})` : ''}` : 'UNRESPONSIVE') : `offline since ${e.lastSeen ?? '?'}`;
    const who = e.identity ? ` ${JSON.stringify(e.identity)}` : '';
    const vp = e.caps?.viewport ? ` ${e.caps.viewport.w}x${e.caps.viewport.h}${e.caps.touch ? ' touch' : ''}` : '';
    const standin = e.standin ? ` · stand-in ${e.standin.name}@${e.standin.version}${e.standin.ok ? '' : ` FAILED(${e.standin.phase})`}` : '';
    console.log(`${e.id}${who} ${state}${vp} · ${mods(e.modules)}${standin}${e.fresh ? ' · not set up by the backbone yet' : ''}`);
  }
}

function print(v) {
  console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
}

function need(i, what) {
  if (args[i] === undefined) throw new Error(`missing <${what}>\n\n${USAGE}`);
  return args[i];
}

function enc(s) {
  return encodeURIComponent(s);
}

function seconds(s) {
  const m = /^(\d+)([smhd]?)$/.exec(s);
  if (!m) throw new Error(`bad duration ${s}`);
  return Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
}

function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (k === 'json' || k === 'show' || k === 'framed') flags[k] = true;
      else flags[k] = argv[++i];
    } else {
      args.push(a);
    }
  }
  return { args, flags };
}

// The host: serves the framework files, the join flow, each wisp's endpoint shell and
// socket, and the agent API. Everything the agent may do goes through /api with the
// agent token; a browser holding a wisp cookie can only join and send events.
import { createServer } from 'node:http';
import { readFileSync, readdirSync, mkdirSync, existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Wisp, NAME_RE, httpError } from './wisp.mjs';
import { config, agentToken } from './config.mjs';
import { vapidKeys } from './webpush.mjs';

const FRAMEWORK_FILES = {
  'boot.js': new URL('../client/boot.js', import.meta.url),
  'errors.mjs': new URL('../shared/errors.mjs', import.meta.url),
};

export function startServer() {
  const wispsDir = join(config.stateDir, 'wisps');
  mkdirSync(wispsDir, { recursive: true });
  const token = Buffer.from(agentToken({ create: true }));
  const push = { vapid: vapidKeys(join(config.stateDir, 'vapid.json')), subject: config.publicUrl, hosts: config.pushHosts };
  const wisps = new Map();
  for (const id of readdirSync(wispsDir)) {
    if (existsSync(join(wispsDir, id, 'wisp.json'))) wisps.set(id, new Wisp(wispsDir, id, push));
  }
  const secure = config.publicUrl.startsWith('https:');
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxMessage });

  const handle = (routeFn) => async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    try {
      await routeFn(req, res);
    } catch (err) {
      const status = err.status ?? 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) send(res, status, { error: err.message });
      else res.end();
    }
  };
  const server = createServer(handle(route));
  // The agent API on its own loopback port, out of reach of whatever exposes the browser port.
  const apiServer = config.apiPort ? createServer(handle(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== 'api') throw httpError(404, 'only /api here');
    return apiRoute(req, res, parts, url);
  })) : null;

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    if (parts[0] === '_' && FRAMEWORK_FILES[parts[1]] && parts.length === 2) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(readFileSync(FRAMEWORK_FILES[parts[1]]));
    }

    if (parts[0] === 'w' && parts[1]) {
      const wisp = wisps.get(parts[1]);
      const session = wisp?.session(cookie(req));
      // On a public host a stranger learns nothing, not even whether a wisp exists: every
      // answer below is the same for a wisp that doesn't exist and one they aren't in.
      if (parts[2] === 'sw.js' && parts.length === 3 && (wisp || config.strict)) {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(readFileSync(new URL('../client/sw.js', import.meta.url)));
      }
      if (parts[2] === 'join' && parts[3] && parts.length === 4) return join_(req, res, wisp, parts[3]);
      if (!wisp && !config.strict) return page(res, 404, 'No such wisp', '<p>This wisp does not exist.</p>');
      if (parts.length === 2 && !url.pathname.endsWith('/')) return redirect(res, `/w/${encodeURIComponent(parts[1])}/`);
      // Browsers fetch manifests without cookies unless told otherwise; a public host tells
      // them (crossorigin=use-credentials) and keeps both behind the session.
      if (parts[2] === 'manifest.webmanifest' && parts.length === 3) {
        if (config.strict && !session) return notFound(res);
        res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-cache' });
        return res.end(JSON.stringify(manifest(wisp)));
      }
      if (parts[2] === 'icon.svg' && parts.length === 3) {
        if (config.strict && !session) return notFound(res);
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-cache', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
        return res.end(wisp.meta.app?.icon ?? defaultIcon(wisp));
      }
      if (parts.length === 2) {
        if (!session) return page(res, 403, 'Not invited', '<p>Open the invite link you were given to join this wisp.</p>');
        const base = `/w/${encodeURIComponent(wisp.id)}/`;
        const credentials = config.strict ? ' crossorigin="use-credentials"' : '';
        return page(res, 200, appOf(wisp).name, '<script type="module" src="/_/boot.js"></script>', {
          bare: true,
          shell: true,
          head: `<link rel="manifest" href="${base}manifest.webmanifest"${credentials}><link rel="icon" href="${base}icon.svg">`
            + `<meta name="theme-color" content="${esc(appOf(wisp).color)}">`,
        });
      }
    }

    if (parts[0] === 'api' && !config.apiPort) return apiRoute(req, res, parts, url);

    page(res, 404, 'Not found', '<p>Nothing here.</p>');
  }

  async function join_(req, res, wisp, inviteToken) {
    const gone = () => page(res, 410, 'Invite used or expired', '<p>This invite link has been used or has expired. Ask for a new one.</p>');
    if (!wisp) return gone();
    // Opening the link only shows a button: link previews and mail scanners fetch
    // URLs, and a GET that consumed the invite would burn it before the person clicks.
    if (req.method === 'GET') {
      // Already joined: a link left behind (a bookmark, a pane's URL) leads to the wisp.
      if (wisp.session(cookie(req))) return redirect(res, `/w/${encodeURIComponent(wisp.id)}/`, 303);
      const inv = wisp.invite(inviteToken);
      if (!inv) return gone();
      const who = inv.identity?.name ? ` as <b>${esc(inv.identity.name)}</b>` : '';
      return page(res, 200, `Join ${wisp.id}`,
        `<p>You've been invited to <b>${esc(wisp.id)}</b>${who}.</p>
         <form method="post"><button style="font:inherit;padding:.5em 1.2em">Join</button></form>
         <p style="color:#888;font-size:.85em">The link works once. Joining runs code chosen by the wisp's agent in this tab.</p>`);
    }
    if (req.method !== 'POST') throw httpError(405, 'GET or POST');
    const redeemed = wisp.redeem(inviteToken);
    if (!redeemed) {
      wisp.log('invite.failed', { detail: 'used, expired or never issued' }, { wake: false });
      return gone();
    }
    wisp.log('invite.redeemed', { identity: redeemed.identity }, { wake: false });
    const path = `/w/${encodeURIComponent(wisp.id)}/`;
    // On the tailnet, over HTTPS, the cookie also works where a wisp is framed by another
    // site (a harness viewer's pane); Partitioned keeps that login apart from the top-level
    // one. A public host is never framed, so it uses the plain, stricter Lax.
    const sameSite = secure && !config.strict ? 'SameSite=None; Secure; Partitioned' : `SameSite=Lax${secure ? '; Secure' : ''}`;
    res.writeHead(303, {
      location: path,
      'set-cookie': `mist=${redeemed.secret}; Path=${path}; HttpOnly; Max-Age=${Math.round(config.sessionDays * 86400)}; ${sameSite}`,
    });
    res.end();
  }

  async function apiRoute(req, res, parts, url) {
    const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (given.length !== token.length || !timingSafeEqual(given, token)) throw httpError(401, 'agent token required');
    return api(req, res, parts.slice(1), url);
  }

  async function api(req, res, p, url) {
    const m = req.method;
    if (p[0] !== 'wisps') throw httpError(404, 'unknown API path');
    if (p.length === 1 && m === 'GET') return send(res, 200, [...wisps.values()].map((h) => h.overview()));
    if (p.length === 1 && m === 'POST') {
      const { id, notify = null } = await json(req);
      if (!NAME_RE.test(id ?? '')) throw httpError(400, 'wisp id: letters, digits, - and _ only');
      if (wisps.has(id)) throw httpError(409, `wisp ${id} exists`);
      wisps.set(id, Wisp.create(wispsDir, id, { notify }, push));
      return send(res, 201, wisps.get(id).overview());
    }
    const wisp = wisps.get(p[1]);
    if (!wisp) throw httpError(404, `no wisp ${p[1]}`);
    if (p.length === 2 && m === 'GET') return send(res, 200, wisp.overview());
    if (p.length === 2 && m === 'DELETE') {
      wisp.close({ evict: true });
      wisps.delete(wisp.id);
      rmSync(wisp.dir, { recursive: true, force: true });
      return send(res, 200, { deleted: wisp.id });
    }
    if (p.length === 2 && m === 'PATCH') {
      const body = await json(req);
      if ('notify' in body) { wisp.meta.notify = body.notify; wisp.save('wisp'); }
      if ('app' in body) { wisp.meta.app = { ...wisp.meta.app, ...body.app }; wisp.save('wisp'); }
      return send(res, 200, wisp.overview());
    }
    if (p[2] === 'sessions' && p.length === 3 && m === 'GET') return send(res, 200, wisp.listSessions());
    if (p[2] === 'sessions' && p.length === 4 && m === 'DELETE') return send(res, 200, wisp.revoke(p[3]));
    if (p[2] === 'invites' && m === 'POST') {
      const { identity = null, ttlSeconds = 7 * 86400 } = await json(req);
      const t = wisp.createInvite(identity, ttlSeconds * 1000);
      return send(res, 201, { url: `${config.publicUrl}/w/${encodeURIComponent(wisp.id)}/join/${t}`, expiresInSeconds: ttlSeconds });
    }
    if (p[2] === 'events' && m === 'GET') {
      const since = Number(url.searchParams.get('since') ?? wisp.nextEventId - 1 - 20);
      const wait = Math.min(Number(url.searchParams.get('wait') ?? 0), 300) * 1000;
      return send(res, 200, await wisp.waitForEvents(Math.max(0, since), wait));
    }
    const target = p[2];
    if (!target) throw httpError(404, 'unknown API path');
    if (p.length === 3 && m === 'DELETE') { wisp.forget(target); return send(res, 200, { forgotten: target }); }
    const kind = target === 'backbone' ? 'backbone' : 'endpoint';
    if (p[3] === 'modules' && p[4]) {
      if (m === 'PUT') return send(res, 200, wisp.push(target, p[4], await text(req)));
      if (m === 'DELETE') { wisp.remove(target, p[4]); return send(res, 200, { removed: p[4] }); }
      if (m === 'GET') {
        const version = Number(url.searchParams.get('version') ?? wisp.meta.next[kind][p[4]]);
        if (!wisp.versions(kind, p[4]).includes(version)) throw httpError(404, `no ${kind} module ${p[4]}@${version}`);
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'x-versions': wisp.versions(kind, p[4]).join(',') });
        return res.end(wisp.readCode(kind, p[4], version));
      }
    }
    if (p[3] === 'eval' && m === 'POST') return send(res, 200, await wisp.evaluate(target, await text(req)));
    if (p[3] === 'restart' && m === 'POST') { await wisp.restart(target); return send(res, 200, { ok: true }); }
    throw httpError(404, 'unknown API path');
  }

  server.on('upgrade', (req, socket, head) => {
    const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const wisp = parts[0] === 'w' && parts[2] === 'ws' && parts.length === 3 ? wisps.get(parts[1]) : null;
    const session = wisp?.session(cookie(req));
    // A cookie alone is not enough: any page the browser visits could open this socket
    // and the cookie would ride along (cross-site WebSocket hijacking).
    if (!wisp || !session || !sameOrigin(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wisp.attach(ws, session));
  });

  apiServer?.listen(config.apiPort, config.apiBind);
  // A deploy that can't restart a service it doesn't own touches this file instead: the
  // host exits cleanly, and its service manager starts the new code.
  const stamp = process.env.MIST_RESTART_STAMP;
  if (stamp) {
    const mtime = () => { try { return statSync(stamp).mtimeMs; } catch { return 0; } };
    const started = mtime();
    setInterval(() => { if (mtime() !== started) { console.log('deploy stamp changed; exiting for a restart'); shutdown(); } }, 5000).unref();
  }
  server.listen(config.port, config.bind, () => {
    console.log(`tangible-mist host on http://${config.bind}:${config.port} (public ${config.publicUrl}${config.strict ? ', public profile' : ''}${config.apiPort ? `, API on ${config.apiBind}:${config.apiPort}` : ''}), ${wisps.size} wisp(s)`);
  });

  const shutdown = () => {
    for (const h of wisps.values()) h.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  let o;
  try { o = new URL(origin); } catch { return false; }
  if (o.origin === new URL(config.publicUrl).origin) return true;
  // A public host knows its one name; a Host header proves nothing a client can't forge.
  return !config.strict && o.host === req.headers.host;
}

function notFound(res) {
  page(res, 404, 'Not found', '<p>Nothing here.</p>');
}

function cookie(req) {
  const m = /(?:^|;\s*)mist=([^;]+)/.exec(req.headers.cookie ?? '');
  return m ? m[1] : null;
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body, null, 2) + '\n');
}

function redirect(res, location, status = 301) {
  res.writeHead(status, { location });
  res.end();
}

function page(res, status, title, body, { bare = false, head = '', shell = false } = {}) {
  // The wisp page gets the full policy; every other page needs no script at all.
  const csp = shell
    ? (config.csp ?? `frame-ancestors ${config.frameAncestors}`)
    : `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors ${config.frameAncestors}`;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': csp,
  });
  const style = bare ? '' : '<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem}</style>';
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${head}${style}</head><body>${body}</body></html>`);
}

// Each wisp installs as its own app: its scope is the wisp's path, so apps of one host
// do not overlap, and the wisp cookie (path-scoped the same way) works inside it.
function appOf(wisp) {
  const hue = [...wisp.id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  return { name: wisp.id, color: `hsl(${hue} 55% 42%)`, ...wisp.meta.app };
}

function manifest(wisp) {
  const base = `/w/${encodeURIComponent(wisp.id)}/`;
  const app = appOf(wisp);
  return {
    id: base,
    name: app.name,
    short_name: app.shortName ?? app.name,
    start_url: base,
    scope: base,
    display: 'standalone',
    theme_color: app.color,
    background_color: app.background ?? '#ffffff',
    icons: [{ src: `${base}icon.svg`, sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
  };
}

function defaultIcon(wisp) {
  const app = appOf(wisp);
  const letter = esc([...app.name][0]?.toUpperCase() ?? '?');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="${esc(app.color)}"/>`
    + `<text x="256" y="256" dy=".35em" text-anchor="middle" font-family="-apple-system,system-ui,sans-serif" font-size="280" font-weight="600" fill="#fff">${letter}</text></svg>`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

async function text(req, limit = 4 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw httpError(413, 'body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function json(req) {
  const t = await text(req);
  if (!t) return {};
  try { return JSON.parse(t); } catch { throw httpError(400, 'body must be JSON'); }
}

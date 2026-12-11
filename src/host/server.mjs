// The host: serves the framework files, the join flow, each hub's endpoint shell and
// socket, and the agent API. Everything the agent may do goes through /api with the
// agent token; a browser holding a hub cookie can only join and send events.
import { createServer } from 'node:http';
import { readFileSync, readdirSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Hub, NAME_RE, httpError } from './hub.mjs';
import { config, agentToken } from './config.mjs';

const FRAMEWORK_FILES = {
  'boot.js': new URL('../client/boot.js', import.meta.url),
  'errors.mjs': new URL('../shared/errors.mjs', import.meta.url),
};

export function startServer() {
  const hubsDir = join(config.stateDir, 'hubs');
  mkdirSync(hubsDir, { recursive: true });
  const token = Buffer.from(agentToken({ create: true }));
  const hubs = new Map();
  for (const id of readdirSync(hubsDir)) {
    if (existsSync(join(hubsDir, id, 'hub.json'))) hubs.set(id, new Hub(hubsDir, id));
  }
  const secure = config.publicUrl.startsWith('https:');
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

  const server = createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      const status = err.status ?? 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) send(res, status, { error: err.message });
      else res.end();
    }
  });

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    if (parts[0] === '_' && FRAMEWORK_FILES[parts[1]] && parts.length === 2) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(readFileSync(FRAMEWORK_FILES[parts[1]]));
    }

    if (parts[0] === 'h' && parts[1]) {
      const hub = hubs.get(parts[1]);
      if (!hub) return page(res, 404, 'No such hub', '<p>This hub does not exist.</p>');
      if (parts[2] === 'join' && parts[3] && parts.length === 4) return join_(req, res, hub, parts[3]);
      // Browsers fetch manifests without cookies, so these two are public: a name, a color, an icon.
      if (parts[2] === 'manifest.webmanifest' && parts.length === 3) {
        res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-cache' });
        return res.end(JSON.stringify(manifest(hub)));
      }
      if (parts[2] === 'icon.svg' && parts.length === 3) {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-cache' });
        return res.end(hub.meta.app?.icon ?? defaultIcon(hub));
      }
      if (parts.length === 2 && !url.pathname.endsWith('/')) return redirect(res, `/h/${encodeURIComponent(hub.id)}/`);
      if (parts.length === 2) {
        if (!hub.session(cookie(req))) return page(res, 403, 'Not invited', '<p>Open the invite link you were given to join this hub.</p>');
        const base = `/h/${encodeURIComponent(hub.id)}/`;
        return page(res, 200, appOf(hub).name, '<script type="module" src="/_/boot.js"></script>', {
          bare: true,
          head: `<link rel="manifest" href="${base}manifest.webmanifest"><link rel="icon" href="${base}icon.svg">`
            + `<meta name="theme-color" content="${esc(appOf(hub).color)}">`,
        });
      }
    }

    if (parts[0] === 'api') {
      const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (given.length !== token.length || !timingSafeEqual(given, token)) throw httpError(401, 'agent token required');
      return api(req, res, parts.slice(1), url);
    }

    page(res, 404, 'Not found', '<p>Nothing here.</p>');
  }

  async function join_(req, res, hub, inviteToken) {
    // Opening the link only shows a button: link previews and mail scanners fetch
    // URLs, and a GET that consumed the invite would burn it before the person clicks.
    if (req.method === 'GET') {
      // Already joined: a link left behind (a bookmark, a pane's URL) leads to the hub.
      if (hub.session(cookie(req))) return redirect(res, `/h/${encodeURIComponent(hub.id)}/`, 303);
      const inv = hub.invite(inviteToken);
      if (!inv) return page(res, 410, 'Invite used or expired', '<p>This invite link has been used or has expired. Ask for a new one.</p>');
      const who = inv.identity?.name ? ` as <b>${esc(inv.identity.name)}</b>` : '';
      return page(res, 200, `Join ${hub.id}`,
        `<p>You've been invited to <b>${esc(hub.id)}</b>${who}.</p>
         <form method="post"><button style="font:inherit;padding:.5em 1.2em">Join</button></form>
         <p style="color:#888;font-size:.85em">The link works once. Joining runs code chosen by the hub's agent in this tab.</p>`);
    }
    if (req.method !== 'POST') throw httpError(405, 'GET or POST');
    const secret = hub.redeem(inviteToken);
    if (!secret) return page(res, 410, 'Invite used or expired', '<p>This invite link has been used or has expired.</p>');
    const path = `/h/${encodeURIComponent(hub.id)}/`;
    res.writeHead(303, {
      location: path,
      // Over HTTPS the cookie also works where a hub is framed by another site (a harness
      // viewer's pane); Partitioned keeps that framed login apart from the top-level one.
      'set-cookie': `mist=${secret}; Path=${path}; HttpOnly; Max-Age=31536000; ${secure ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax'}`,
    });
    res.end();
  }

  async function api(req, res, p, url) {
    const m = req.method;
    if (p[0] !== 'hubs') throw httpError(404, 'unknown API path');
    if (p.length === 1 && m === 'GET') return send(res, 200, [...hubs.values()].map((h) => h.overview()));
    if (p.length === 1 && m === 'POST') {
      const { id, notify = null } = await json(req);
      if (!NAME_RE.test(id ?? '')) throw httpError(400, 'hub id: letters, digits, - and _ only');
      if (hubs.has(id)) throw httpError(409, `hub ${id} exists`);
      hubs.set(id, Hub.create(hubsDir, id, { notify }));
      return send(res, 201, hubs.get(id).overview());
    }
    const hub = hubs.get(p[1]);
    if (!hub) throw httpError(404, `no hub ${p[1]}`);
    if (p.length === 2 && m === 'GET') return send(res, 200, hub.overview());
    if (p.length === 2 && m === 'DELETE') {
      hub.close({ evict: true });
      hubs.delete(hub.id);
      rmSync(hub.dir, { recursive: true, force: true });
      return send(res, 200, { deleted: hub.id });
    }
    if (p.length === 2 && m === 'PATCH') {
      const body = await json(req);
      if ('notify' in body) { hub.meta.notify = body.notify; hub.save('hub'); }
      if ('app' in body) { hub.meta.app = { ...hub.meta.app, ...body.app }; hub.save('hub'); }
      return send(res, 200, hub.overview());
    }
    if (p[2] === 'invites' && m === 'POST') {
      const { identity = null, ttlSeconds = 7 * 86400 } = await json(req);
      const t = hub.createInvite(identity, ttlSeconds * 1000);
      return send(res, 201, { url: `${config.publicUrl}/h/${encodeURIComponent(hub.id)}/join/${t}`, expiresInSeconds: ttlSeconds });
    }
    if (p[2] === 'events' && m === 'GET') {
      const since = Number(url.searchParams.get('since') ?? hub.nextEventId - 1 - 20);
      const wait = Math.min(Number(url.searchParams.get('wait') ?? 0), 300) * 1000;
      return send(res, 200, await hub.waitForEvents(Math.max(0, since), wait));
    }
    const target = p[2];
    if (!target) throw httpError(404, 'unknown API path');
    const kind = target === 'backbone' ? 'backbone' : 'endpoint';
    if (p[3] === 'modules' && p[4]) {
      if (m === 'PUT') return send(res, 200, hub.push(target, p[4], await text(req)));
      if (m === 'DELETE') { hub.remove(target, p[4]); return send(res, 200, { removed: p[4] }); }
      if (m === 'GET') {
        const version = Number(url.searchParams.get('version') ?? hub.meta.next[kind][p[4]]);
        if (!hub.versions(kind, p[4]).includes(version)) throw httpError(404, `no ${kind} module ${p[4]}@${version}`);
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'x-versions': hub.versions(kind, p[4]).join(',') });
        return res.end(hub.readCode(kind, p[4], version));
      }
    }
    if (p[3] === 'eval' && m === 'POST') return send(res, 200, await hub.evaluate(target, await text(req)));
    if (p[3] === 'restart' && m === 'POST') { await hub.restart(target); return send(res, 200, { ok: true }); }
    throw httpError(404, 'unknown API path');
  }

  server.on('upgrade', (req, socket, head) => {
    const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const hub = parts[0] === 'h' && parts[2] === 'ws' && parts.length === 3 ? hubs.get(parts[1]) : null;
    const session = hub?.session(cookie(req));
    // A cookie alone is not enough: any page the browser visits could open this socket
    // and the cookie would ride along (cross-site WebSocket hijacking).
    if (!hub || !session || !sameOrigin(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, session));
  });

  server.listen(config.port, config.bind, () => {
    console.log(`tangible-mist host on http://${config.bind}:${config.port} (public ${config.publicUrl}), ${hubs.size} hub(s)`);
  });

  const shutdown = () => {
    for (const h of hubs.values()) h.close();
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
  return o.origin === new URL(config.publicUrl).origin || o.host === req.headers.host;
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

function page(res, status, title, body, { bare = false, head = '' } = {}) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': `frame-ancestors ${config.frameAncestors}`,
  });
  const style = bare ? '' : '<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem}</style>';
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${head}${style}</head><body>${body}</body></html>`);
}

// Each hub installs as its own app: its scope is the hub's path, so apps of one host
// do not overlap, and the hub cookie (path-scoped the same way) works inside it.
function appOf(hub) {
  const hue = [...hub.id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  return { name: hub.id, color: `hsl(${hue} 55% 42%)`, ...hub.meta.app };
}

function manifest(hub) {
  const base = `/h/${encodeURIComponent(hub.id)}/`;
  const app = appOf(hub);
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

function defaultIcon(hub) {
  const app = appOf(hub);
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

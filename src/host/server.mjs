// The host: serves the framework files, the join flow, each wisp's endpoint shell and
// socket, and the agent API. Everything the agent may do goes through /api with the
// agent token; a browser holding a wisp cookie can only join and send events.
import { createServer } from 'node:http';
import { readdirSync, mkdirSync, existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Wisp, NAME_RE, httpError } from './wisp.mjs';
import { config, agentToken } from './config.mjs';
import { vapidKeys } from './webpush.mjs';
import { coreKey } from './edge-link.mjs';
import {
  FRAMEWORK_FILES, script, worker, wantsWorker, WATCH_SCRIPTS, page as webPage, shellBody, shellHead, joinPage, appOf, sendManifest, sendIcon,
  sessionCookie, cookie, send, redirect, pathParts, text, json, signedOut, signedIn as answerSignedIn,
} from '../shared/web.mjs';
import { sendLib } from '../shared/libs.mjs';

const page = (res, status, title, body, opts = {}) => webPage(res, status, title, body, { ...opts, csp: config.csp, frameAncestors: config.frameAncestors });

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
    const parts = pathParts(req.url);
    if (parts[0] !== 'api') throw httpError(404, 'only /api here');
    return apiRoute(req, res, parts, url);
  })) : null;

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const parts = pathParts(req.url);

    if (wantsWorker(req)) return worker(res, { own: false, epoch: config.epoch });
    if (parts[0] === '_' && Object.hasOwn(FRAMEWORK_FILES, parts[1]) && parts.length === 2) return script(res, FRAMEWORK_FILES[parts[1]]);
    if (sendLib(req, res, parts)) return;

    if (parts[0] === 'w' && parts[1]) {
      // A wisp with an edge is reached only through its edge.
      const wisp = browserWisp(parts[1]);
      const session = wisp?.session(cookie(req));
      // On a public host a stranger learns nothing, not even whether a wisp exists: every
      // answer below is the same for a wisp that doesn't exist and one they aren't in.
      if (parts[2] === 'sw.js' && parts.length === 3 && (wisp || config.strict)) {
        return worker(res, { own: false, epoch: config.epoch });
      }
      if (parts[2] === 'join' && parts[3] && parts.length === 4) return join_(req, res, wisp, parts[3]);
      if (!wisp && !config.strict) return page(res, 404, 'No such wisp', '<p>This wisp does not exist.</p>');
      if (parts.length === 2 && !url.pathname.endsWith('/')) return redirect(res, `/w/${encodeURIComponent(parts[1])}/`);
      // Browsers fetch manifests without cookies unless told otherwise; a public host tells
      // them (crossorigin=use-credentials) and keeps both behind the session.
      if (parts[2] === 'manifest.webmanifest' && parts.length === 3) {
        if (config.strict && !session) return notFound(res);
        return sendManifest(res, wisp.id, wisp.appearance());
      }
      if (parts[2] === 'icon.svg' && parts.length === 3) {
        if (config.strict && !session) return notFound(res);
        return sendIcon(res, wisp.id, wisp.meta.app);
      }
      if (parts[2] === 'signed-in' && parts.length === 3) return answerSignedIn(req, res, session);
      if (parts.length === 2) {
        if (!session) return page(res, 403, 'Not invited', '<p>Open the invite link you were given to join this wisp.</p>', { headers: signedOut(req, false) });
        return page(res, 200, appOf(wisp.id, wisp.meta.app).name, shellBody(), {
          bare: true, shell: true, head: shellHead(wisp.id, wisp.meta.app, { credentials: config.strict, session: session.hash, own: false, epoch: config.epoch }),
          headers: { 'set-cookie': signedIn(wisp, cookie(req)), 'x-mist': 'page', ...(config.csp ? {} : { 'content-security-policy-report-only': WATCH_SCRIPTS }) },
        });
      }
    }

    if (parts[0] === 'api' && !config.apiPort) return apiRoute(req, res, parts, url);

    page(res, 404, 'Not found', '<p>Nothing here.</p>');
  }

  // The session's cookie, with its full time ahead of it: set on joining and again with every
  // page, so a device in use stays signed in. On the tailnet, over HTTPS, it also works where a
  // wisp is framed by another site (a harness viewer's pane); Partitioned keeps that login
  // apart from the top-level one. A public host is never framed, so it uses the plain,
  // stricter Lax.
  function signedIn(wisp, secret) {
    const sameSite = secure && !config.strict ? 'SameSite=None; Secure; Partitioned' : `SameSite=Lax${secure ? '; Secure' : ''}`;
    return sessionCookie(secret, `/w/${encodeURIComponent(wisp.id)}/`, Math.round(config.sessionDays * 86400), sameSite);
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
      return page(res, 200, `Join ${wisp.id}`, joinPage(wisp.id, inv.identity));
    }
    if (req.method !== 'POST') throw httpError(405, 'GET or POST');
    const redeemed = wisp.redeem(inviteToken);
    if (!redeemed) {
      wisp.log('invite.failed', { detail: 'used, expired or never issued' }, { wake: false });
      return gone();
    }
    wisp.log('invite.redeemed', { identity: redeemed.identity }, { wake: false });
    const path = `/w/${encodeURIComponent(wisp.id)}/`;
    res.writeHead(303, { location: path, 'set-cookie': signedIn(wisp, redeemed.secret) });
    res.end();
  }

  async function apiRoute(req, res, parts, url) {
    const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (given.length !== token.length || !timingSafeEqual(given, token)) throw httpError(401, 'agent token required');
    return api(req, res, parts.slice(1), url);
  }

  async function api(req, res, p, url) {
    const m = req.method;
    if (p[0] === 'core-key' && p.length === 1 && m === 'GET') return send(res, 200, { key: coreKey().publicKey });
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
      if ('app' in body && 'share' in (body.app ?? {})) {
        const kinds = body.app.share;
        if (!Array.isArray(kinds) || kinds.length > 20 || !kinds.every((k) => /^[a-z]+\/(\*|[\w.+-]+)$/.test(k))) throw httpError(400, 'share: kinds of files such as application/pdf,image/*');
      }
      if ('app' in body) { wisp.meta.app = { ...wisp.meta.app, ...body.app }; wisp.save('wisp'); wisp.link?.sendApp(); }
      if ('noticeTo' in body) {
        const names = body.noticeTo;
        if (!Array.isArray(names) || names.length > 20 || !names.every((n) => typeof n === 'string' && n.length <= 64)) throw httpError(400, 'noticeTo: a list of names');
        wisp.meta.noticeTo = names;
        wisp.save('wisp');
      }
      if ('edge' in body) wisp.setEdge(body.edge);
      return send(res, 200, wisp.overview());
    }
    if (p[2] === 'sessions' && p.length === 3 && m === 'GET') return send(res, 200, wisp.listSessions());
    if (p[2] === 'sessions' && p.length === 4 && m === 'DELETE') return send(res, 200, wisp.revoke(p[3]));
    if (p[2] === 'invites' && m === 'POST') {
      const { identity = null, ttlSeconds = 7 * 86400, framed = false } = await json(req);
      const t = wisp.createInvite(identity, ttlSeconds * 1000, { framed: framed === true });
      const publicUrl = wisp.meta.edge?.publicUrl ?? config.publicUrl;
      return send(res, 201, { url: `${publicUrl}/w/${encodeURIComponent(wisp.id)}/join/${t}`, expiresInSeconds: ttlSeconds });
    }
    if (p[2] === 'events' && m === 'GET') {
      const since = Number(url.searchParams.get('since') ?? wisp.nextEventId - 1 - 20);
      const wait = Math.min(Number(url.searchParams.get('wait') ?? 0), 300) * 1000;
      return send(res, 200, await wisp.waitForEvents(Math.max(0, since), wait));
    }
    const target = p[2];
    if (!target) throw httpError(404, 'unknown API path');
    if (p.length === 3 && m === 'DELETE') { wisp.forget(target); return send(res, 200, { forgotten: target }); }
    const kind = target === 'backbone' ? 'backbone' : target === 'stand-in' ? 'standin' : 'endpoint';
    if (p[3] === 'modules' && p[4]) {
      if (m === 'PUT') return send(res, 200, wisp.push(target, p[4], await text(req), 'agent', { days: url.searchParams.get('days') }));
      if (m === 'DELETE') { wisp.remove(target, p[4]); return send(res, 200, { removed: p[4] }); }
      if (m === 'GET') {
        const version = Number(url.searchParams.get('version') ?? wisp.meta.next[kind]?.[p[4]]);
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
    const parts = pathParts(req.url);
    const wisp = parts[0] === 'w' && parts[2] === 'ws' && parts.length === 3 ? browserWisp(parts[1]) : null;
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

  function browserWisp(id) {
    const wisp = wisps.get(id);
    return wisp?.meta.edge ? undefined : wisp;
  }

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

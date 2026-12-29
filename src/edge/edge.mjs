// The edge: everything of one wisp that a browser talks to, on a machine the open internet
// reaches, apart from the wisp's core. It serves the fixed files, runs the join flow, keeps
// sessions, and relays tab sockets to the core, which dials in on the link port and must
// prove its key. It holds no credential for anything; see docs/edge.md.
import { createServer } from 'node:http';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { edgeConfig as cfg } from './config.mjs';
import { EdgeStore } from './store.mjs';
import { HeldQueue } from './held.mjs';
import { createGate } from './gate.mjs';
import { loadOrCreateKey, publicKeyFrom, nonce, validNonce, signAs, verifyAs } from '../shared/link-auth.mjs';
import { capError, bucket } from '../shared/limits.mjs';
import {
  FRAMEWORK_FILES, script, worker, wantsWorker, page as webPage, shellBody, shellHead, joinPage, appOf, sendManifest, sendIcon,
  sessionCookie, cookie, pathParts, framedBy, signedOut, signedIn as answerSignedIn,
} from '../shared/web.mjs';
import { sendLib } from '../shared/libs.mjs';

const AUTH_WAIT_MS = 10000;
const HELLO_WAIT_MS = 10000;
const LINK_SILENT_MS = 45000;
const PRE_AUTH_MAX = 2048;
const FROM_TABS = new Set(['hb', 'visibility', 'frozen', 'push.subscribe', 'push.unsubscribe', 'error', 'module.status', 'standin.status', 'waiting', 'msg', 'eval.result']);
// Worth keeping while the core is away; heartbeats and eval answers are not. A message (msg)
// goes through the queue always, so that it is confirmed before it is forgotten.
const KEPT = new Set(['msg', 'error', 'push.subscribe', 'push.unsubscribe']);

export function edgeKey({ create = true } = {}) {
  const file = join(cfg.stateDir, 'edge-key.pem');
  if (!create && !existsSync(file)) throw new Error(`no edge key in ${cfg.stateDir} yet (it is made on first start)`);
  return loadOrCreateKey(file);
}

export function startEdge() {
  if (!cfg.wisp || !/^[A-Za-z0-9_-]{1,64}$/.test(cfg.wisp)) throw new Error('MIST_EDGE_WISP must name the one wisp this edge serves');
  if (!cfg.publicUrl) throw new Error('MIST_PUBLIC_URL must be the public address browsers use');
  mkdirSync(cfg.stateDir, { recursive: true });
  const key = edgeKey();
  const coreKey = cfg.coreKey ? publicKeyFrom(cfg.coreKey) : null;
  const store = new EdgeStore(cfg.stateDir, cfg);
  const held = new HeldQueue(cfg.stateDir, cfg);
  const gate = cfg.gate ? createGate(cfg.gate) : null;
  if (gate && store.gateKeys) gate.setKeys(store.gateKeys);
  const secure = cfg.publicUrl.startsWith('https:');
  const base = `/w/${encodeURIComponent(cfg.wisp)}/`;
  const tabs = new Map();
  const joins = { all: bucket(cfg.joinRate.all.perSecond, cfg.joinRate.all.burst), byIp: new Map() };
  let link = null;

  // Only what a --framed invite made may be framed, and only by MIST_FRAME_ANCESTORS.
  const framing = (framed) => (framed && cfg.frameAncestors ? cfg.frameAncestors : "'none'");
  const page = (res, status, title, body, { framed = false, ...opts } = {}) => webPage(res, status, title, body, {
    ...opts, csp: framedBy(cfg.csp, framing(framed)), frameAncestors: framing(framed),
  });
  const notFound = (res) => page(res, 404, 'Not found', '<p>Nothing here.</p>');

  // ---- to the core, or into the queue while it is away

  const toCore = (msg) => {
    if (link) link.send(JSON.stringify(msg));
    else held.add(msg.t, msg);
  };
  // A device in use stays signed in: the edge notes it, and the core hears of it.
  const used = (session) => {
    const at = store.touch(session.hash);
    if (at && link) link.send(JSON.stringify({ t: 'session.used', hash: session.hash, used: at }));
  };
  const report = (type, detail, identity) => toCore({ t: 'log', type, detail, ...(identity ? { identity } : {}) });

  // ---- browsers

  const server = createServer((req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    if (secure) res.setHeader('strict-transport-security', 'max-age=31536000');
    try {
      route(req, res);
    } catch (err) {
      console.error(`edge: answering ${described(req)} failed: ${err.name}${isJoin(req) ? '' : `: ${err.message}`}`);
      if (!res.headersSent) notFound(res);
      else res.end();
    }
  });

  // The edge's log never holds a request's path: a join path carries a live invite.
  const isJoin = (req) => pathParts(req.url)[2] === 'join';
  const described = (req) => (isJoin(req)
    ? `join ${createHash('sha256').update(pathParts(req.url)[3] ?? '').digest('hex').slice(0, 8)}`
    : `a ${String(req.method).slice(0, 10)} request`);

  // Before the session check, only the join flow and the fixed files answer. Everything
  // else is a 404 that does no further work.
  function route(req, res) {
    // Before the gate, too: a foreign worker must go even where nobody is signed in any more.
    if (wantsWorker(req)) return worker(res, { own: true, epoch: cfg.epoch });
    const claims = gated(req);
    if (claims === false) return page(res, gate.ready ? 403 : 503, 'Not allowed', '<p>Sign in through the front door first.</p>');
    const parts = pathParts(req.url);
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (get && parts[0] === '_' && parts.length === 2 && Object.hasOwn(FRAMEWORK_FILES, parts[1])) return script(res, FRAMEWORK_FILES[parts[1]]);
    if (sendLib(req, res, parts)) return;
    if (parts[0] !== 'w' || parts[1] !== cfg.wisp) return notFound(res);
    if (get && parts[2] === 'sw.js' && parts.length === 3) return worker(res, { own: true, epoch: cfg.epoch });
    if (parts[2] === 'join' && parts.length === 4) return join_(req, res, parts[3], claims);
    if (!get) return notFound(res);
    const session = store.session(cookie(req), claims);
    if (parts.length === 2) {
      if (!new URL(req.url, 'http://x').pathname.endsWith('/')) return notFound(res);
      if (!session) return page(res, 403, 'Not invited', '<p>Open the invite link you were given to join.</p>', { headers: signedOut(req, true) });
      used(session);
      return page(res, 200, appOf(cfg.wisp, store.app).name, shellBody(), {
        bare: true, shell: true, head: shellHead(cfg.wisp, store.app, { credentials: true, session: session.hash, own: true, epoch: cfg.epoch }), framed: session.framed,
        headers: { 'set-cookie': signedIn(cookie(req), session.framed), 'x-mist': 'page' },
      });
    }
    if (parts[2] === 'signed-in' && parts.length === 3) return answerSignedIn(req, res, session);
    if (!session || parts.length !== 3) return notFound(res);
    if (parts[2] === 'manifest.webmanifest') return sendManifest(res, cfg.wisp, store.app);
    if (parts[2] === 'icon.svg') return sendIcon(res, cfg.wisp, store.app);
    return notFound(res);
  }

  // The session's cookie, with its full time ahead of it. Inside a frame of another site only
  // a SameSite=None cookie arrives; Partitioned ties it to that frame's top-level site, so it
  // works nowhere else.
  function signedIn(secret, framed) {
    const sameSite = framed && cfg.frameAncestors && secure ? 'SameSite=None; Secure; Partitioned' : `SameSite=Lax${secure ? '; Secure' : ''}`;
    return sessionCookie(secret, base, Math.round(cfg.sessionDays * 86400), sameSite);
  }

  // undefined: no gate; false: the gate's token is missing or wrong; else its claims.
  function gated(req) {
    if (!gate) return undefined;
    return (gate.ready && gate.check(req)) || false;
  }

  function join_(req, res, token, claims) {
    const gone = () => page(res, 410, 'Invite used or expired', '<p>This invite link has been used or has expired. Ask for a new one.</p>');
    // Opening the link only shows a button: link previews and mail scanners fetch URLs,
    // and a GET that consumed the invite would burn it before the person clicks.
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (store.session(cookie(req), claims)) return page(res, 303, 'Joined', '', { headers: { location: base } });
      const inv = store.invite(token);
      return inv ? page(res, 200, `Join ${cfg.wisp}`, joinPage(cfg.wisp, inv.identity), { framed: inv.framed }) : gone();
    }
    if (req.method !== 'POST') return notFound(res);
    const ip = clientIp(req);
    if (!joins.all.take() || !joinBucket(ip).take()) {
      report('invite.throttled', `too many join attempts${cfg.clientIpHeader ? ` from ${ip}` : ''}`);
      return page(res, 429, 'Slow down', '<p>Too many attempts. Try again in a few minutes.</p>', { headers: { 'retry-after': '60' } });
    }
    const s = store.redeem(token, claims?.email);
    if (!s) {
      report('invite.failed', 'used, expired or never issued');
      return gone();
    }
    toCore({ t: 'session.new', hash: s.hash, identity: s.identity, created: s.created, device: deviceOf(req.headers['user-agent']), ...(s.framed ? { framed: true } : {}) });
    report('invite.redeemed', '', s.identity);
    res.writeHead(303, { location: base, 'set-cookie': signedIn(s.secret, s.framed) });
    res.end();
  }

  function clientIp(req) {
    const forwarded = cfg.clientIpHeader && req.headers[cfg.clientIpHeader];
    return String(forwarded ?? '').split(',').pop().trim() || req.socket.remoteAddress || '?';
  }

  function joinBucket(ip) {
    if (joins.byIp.size > 10000) joins.byIp.clear();
    if (!joins.byIp.has(ip)) joins.byIp.set(ip, bucket(cfg.joinRate.perIp.perSecond, cfg.joinRate.perIp.burst));
    return joins.byIp.get(ip);
  }

  const tabSockets = new WebSocketServer({ noServer: true, maxPayload: cfg.maxMessage });
  server.on('upgrade', (req, socket, head) => {
    const parts = pathParts(req.url);
    const claims = gated(req);
    const session = claims !== false && parts.length === 3 && parts[0] === 'w' && parts[1] === cfg.wisp && parts[2] === 'ws'
      ? store.session(cookie(req), claims) : null;
    // A cookie alone is not enough: any page the browser visits could open this socket
    // and the cookie would ride along (cross-site WebSocket hijacking).
    if (!session || req.headers.origin !== cfg.publicUrl) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    tabSockets.handleUpgrade(req, socket, head, (ws) => tabConnected(ws, session));
  });

  function tabConnected(ws, session) {
    const tab = { id: randomBytes(9).toString('base64url'), ws, session, hello: null, opened: false, pingPending: false };
    const rate = cfg.rate ? bucket(cfg.rate.perSecond, cfg.rate.burst) : null;
    const helloTimer = setTimeout(() => ws.close(4400, 'no hello'), HELLO_WAIT_MS);
    ws.on('error', () => {});
    ws.on('message', (raw, binary) => {
      if (rate && !rate.take()) {
        report('endpoint.throttled', `over ${cfg.rate.perSecond} messages per second (burst ${cfg.rate.burst}); connection closed`, session.identity);
        ws.close(1008, 'too many messages');
        return;
      }
      if (binary) return;
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
      if (!tab.hello) {
        if (m.t !== 'hello') return;
        clearTimeout(helloTimer);
        tab.hello = { t: 'hello', endpoint: typeof m.endpoint === 'string' ? m.endpoint.slice(0, 64) : null, caps: m.caps ?? {}, hidden: Boolean(m.hidden), ...(Array.isArray(m.running) ? { running: m.running.slice(0, 50) } : {}) };
        tabs.set(tab.id, tab);
        used(session);
        if (link) open(tab);
        else away(tab);
        return;
      }
      if (!FROM_TABS.has(m.t)) return;
      if (m.t === 'visibility') tab.hello.hidden = Boolean(m.hidden);
      const out = m.t === 'error' ? JSON.stringify({ ...capError(m), source: 'endpoint', t: 'error' }) : String(raw);
      if (m.t === 'msg' || (!link && KEPT.has(m.t))) {
        // A message with an id is one its tab keeps until the backbone has it. That the edge has
        // it on its disk spares sending it again with every new connection.
        const kept = held.add('frame', { session: session.hash, endpoint: tab.hello.endpoint, raw: out }, { tab: tab.id });
        if (kept && m.t === 'msg' && typeof m.id === 'string') ws.send(JSON.stringify({ t: 'held', id: m.id }));
      }
      else if (link && tab.opened) link.send(JSON.stringify({ t: 'frame', tab: tab.id, raw: out }));
    });
    ws.on('pong', () => {
      if (!tab.pingPending) return;
      tab.pingPending = false;
      if (link && tab.opened) link.send(JSON.stringify({ t: 'pong', tab: tab.id }));
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (!tabs.delete(tab.id)) return;
      if (link && tab.opened) link.send(JSON.stringify({ t: 'close', tab: tab.id }));
    });
  }

  function open(tab) {
    tab.opened = true;
    link.send(JSON.stringify({ t: 'open', tab: tab.id, session: tab.session.hash, identity: tab.session.identity, hello: tab.hello }));
  }

  // The core is away: the tab hears the operator's text, and what it sends waits on disk.
  function away(tab) {
    tab.opened = false;
    tab.ws.send(JSON.stringify({ t: 'away', text: cfg.away }));
  }

  // ---- the link

  const linkServer = createServer((req, res) => { res.writeHead(404); res.end(); });
  const linkSockets = new WebSocketServer({ noServer: true, maxPayload: cfg.maxMessage * 2 + 1024 * 1024 });
  linkServer.on('upgrade', (req, socket, head) => {
    if (pathParts(req.url).join('/') !== 'link') {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    linkSockets.handleUpgrade(req, socket, head, linkConnected);
  });

  function linkConnected(ws) {
    let stage = 'auth1';
    let coreNonce;
    let mine;
    let lastHeard = Date.now();
    const authTimer = setTimeout(() => ws.terminate(), AUTH_WAIT_MS);
    const silence = setInterval(() => { if (Date.now() - lastHeard > LINK_SILENT_MS) ws.terminate(); }, 5000);
    ws.on('error', () => {});
    ws.on('ping', () => { lastHeard = Date.now(); });
    ws.on('message', (raw) => {
      lastHeard = Date.now();
      if (stage === 'up') return fromCore(raw);
      let m;
      if (raw.length > PRE_AUTH_MAX) return ws.terminate();
      try { m = JSON.parse(raw); } catch { return ws.terminate(); }
      if (stage === 'auth1') {
        if (m?.t !== 'auth1' || m.wisp !== cfg.wisp || !validNonce(m.nonce)) return ws.terminate();
        coreNonce = m.nonce;
        mine = nonce();
        ws.send(JSON.stringify({ t: 'auth2', nonce: mine, sig: signAs('edge', key.privateKey, cfg.wisp, coreNonce, mine) }));
        stage = 'auth3';
        return;
      }
      if (m?.t !== 'auth3' || !coreKey || !verifyAs('core', coreKey, cfg.wisp, coreNonce, mine, m.sig)) {
        console.log(`link refused: ${coreKey ? 'the core did not prove it holds the configured key' : 'no MIST_CORE_KEY is configured'}`);
        return ws.close(4401, 'not the core');
      }
      clearTimeout(authTimer);
      stage = 'up';
      linkUp(ws);
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(silence);
      if (link === ws) linkDown();
    });
  }

  function linkUp(ws) {
    if (link) {
      const old = link;
      linkDown();
      old.terminate();
    }
    link = ws;
    console.log('link up');
    ws.send(JSON.stringify({ t: 'ready', sessions: store.sessionList() }));
    for (const tab of tabs.values()) open(tab);
    // What is held goes once the core has said it can confirm it (held.ready).
  }

  function linkDown() {
    link = null;
    held.linkGone();
    console.log('link down');
    for (const tab of tabs.values()) away(tab);
  }

  function fromCore(raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const tab = typeof m?.tab === 'string' ? tabs.get(m.tab) : null;
    switch (m?.t) {
      case 'frame':
        if (typeof m.raw !== 'string') return;
        if (!tab) return link.send(JSON.stringify({ t: 'close', tab: m.tab }));
        // The tab's endpoint id comes in its welcome; a tab handed over again must keep it.
        if (m.raw.startsWith('{"t":"welcome"')) {
          try { tab.hello.endpoint = JSON.parse(m.raw).endpoint ?? tab.hello.endpoint; } catch {}
        }
        tab.ws.send(m.raw);
        return;
      case 'close': {
        if (!tab) return link.send(JSON.stringify({ t: 'close', tab: m.tab }));
        const code = Number.isInteger(m.code) && (m.code === 1000 || (m.code >= 4000 && m.code <= 4999)) ? m.code : 1000;
        tab.ws.close(code, String(m.reason ?? '').slice(0, 100));
        return;
      }
      case 'ping':
        if (tab) { tab.pingPending = true; tab.ws.ping(); }
        return;
      case 'held.ready': { const to = link; held.linkReady((line) => to.send(line), m.key); return; }
      case 'held.ok': if (typeof m.q === 'string' && Number.isSafeInteger(m.n)) held.confirm(m.q, m.n); return;
      case 'invite.add': store.addInvite(m.hash, m.identity, m.expires, m.framed); return;
      case 'session.revoke':
        store.revoke(m.hash);
        for (const t of tabs.values()) if (t.session.hash === m.hash) t.ws.close(4403, 'session revoked');
        return;
      case 'app': store.setApp(m.app); return;
      case 'gate.keys':
        if (gate && gate.setKeys(m.jwks)) store.setGateKeys(m.jwks);
    }
  }

  server.listen(cfg.port, cfg.bind);
  linkServer.listen(cfg.linkPort, cfg.linkBind, () => {
    console.log(`tangible-mist edge for wisp ${cfg.wisp}: browsers on http://${cfg.bind}:${cfg.port} (public ${cfg.publicUrl}${gate ? ', behind a gate' : ''}), link on ${cfg.linkBind}:${cfg.linkPort}, edge key ${key.publicKey}${coreKey ? '' : ' (no MIST_CORE_KEY: every link is refused)'}`);
  });
  const shutdown = () => process.exit(0);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, linkServer };
}

// "iPhone, Safari": enough to recognise a device, and no free text from the browser.
export function deviceOf(ua = '') {
  const os = [['iPhone', /iPhone/], ['iPad', /iPad/], ['Android', /Android/], ['Windows', /Windows/], ['Mac', /Macintosh|Mac OS X/], ['Linux', /Linux|X11/]]
    .find(([, re]) => re.test(ua))?.[0] ?? 'unknown system';
  const browser = [['Edge', /Edg\//], ['Firefox', /Firefox\/|FxiOS/], ['Chrome', /Chrome\/|CriOS/], ['Safari', /Safari\//]]
    .find(([, re]) => re.test(ua))?.[0] ?? 'unknown browser';
  return `${os}, ${browser}`;
}

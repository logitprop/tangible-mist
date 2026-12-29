// The core's side of a wisp's edge: it dials the edge, proves who it is only after the
// edge has, and turns each tab the edge reports into a socket-shaped object, so the wisp
// can't tell a tab behind an edge from one connected here.
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import WebSocket from 'ws';
import { config } from './config.mjs';
import { loadOrCreateKey, publicKeyFrom, nonce, validNonce, signAs, verifyAs } from '../shared/link-auth.mjs';
import { bucket } from '../shared/limits.mjs';
import { HeldInbox } from './held.mjs';

const AUTH_WAIT_MS = 10000;
const PING_MS = 15000;
const RETRY_MAX_MS = 30000;
const UNREACHABLE_AFTER = 12;
const GATE_KEYS_MS = 6 * 3600 * 1000;
// What a captured edge can push at the core: frames and bytes per second, with bursts.
const FRAMES = [500, 5000];
const BYTES = [16 * 1024 * 1024, 128 * 1024 * 1024];
const EDGE_LOGS = { 'invite.redeemed': false, 'invite.failed': false, 'invite.throttled': true, 'endpoint.throttled': true, 'queue.dropped': true, 'queue.damaged': true, 'queue.gap': true };
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

let key;
export function coreKey() {
  key ??= loadOrCreateKey(join(config.stateDir, 'link-key.pem'));
  return key;
}

// What members say is sealed to this key while the edge holds it. It is the host's alone and
// never handed to a backbone; a backbone's code runs as the same user, though, so nothing
// stops it from reading the file.
let sealing;
const sealKey = () => (sealing ??= loadOrCreateKey(join(config.stateDir, 'seal-key.pem'), 'x25519'));

export function checkEdgeConfig(edge) {
  if (edge === null) return null;
  const url = new URL(edge?.url ?? '');
  if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('the link URL must be ws:// or wss://');
  publicKeyFrom(edge.key);
  const pub = new URL(edge.publicUrl ?? '');
  if (!['http:', 'https:'].includes(pub.protocol)) throw new Error('the public URL must be http(s)://');
  if (edge.gateJwks) {
    const g = new URL(edge.gateJwks);
    if (g.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(g.hostname)) throw new Error('the gate keys URL must be https://');
  }
  return { url: url.href, key: edge.key, publicUrl: pub.origin, ...(edge.gateJwks ? { gateJwks: edge.gateJwks } : {}) };
}

class RemoteSocket extends EventEmitter {
  constructor(link, tab) {
    super();
    this.link = link;
    this.tab = tab;
    this.open = true;
  }

  send(raw) { if (this.open) this.link.send({ t: 'frame', tab: this.tab, raw }); }
  ping() { if (this.open) this.link.send({ t: 'ping', tab: this.tab }); }

  // The edge closes the browser's socket and confirms; without a link there is no one to ask.
  close(code = 1000, reason = '') {
    if (!this.open) return;
    if (!this.link.send({ t: 'close', tab: this.tab, code, reason })) this.gone();
  }

  gone() {
    if (!this.open) return;
    this.open = false;
    this.link.tabs.delete(this.tab);
    this.emit('close');
  }
}

export class EdgeLink {
  constructor(wisp, edge) {
    this.wisp = wisp;
    this.edge = edge;
    this.tabs = new Map();
    this.ws = null;
    this.up = false;
    this.retryMs = 1000;
    this.failures = 0;
    this.inbox = new HeldInbox(wisp, { key: sealKey, confirm: (q, n) => this.send({ t: 'held.ok', q, n }) });
    this.connect();
  }

  connect() {
    if (this.stopped) return;
    const edgeKey = publicKeyFrom(this.edge.key);
    const ws = new WebSocket(this.edge.url, { maxPayload: config.maxMessage * 2 + 1024 * 1024, handshakeTimeout: AUTH_WAIT_MS });
    this.ws = ws;
    const mine = nonce();
    let stage = 'auth2';
    const authTimer = setTimeout(() => ws.terminate(), AUTH_WAIT_MS);
    ws.on('open', () => ws.send(JSON.stringify({ t: 'auth1', wisp: this.wisp.id, nonce: mine })));
    ws.on('message', (raw) => {
      if (stage === 'up') return this.fromEdge(raw);
      let m;
      try { m = JSON.parse(raw); } catch { return ws.terminate(); }
      if (stage === 'auth2') {
        // Nothing of ours goes out before the edge has shown it holds the pinned key.
        if (m?.t !== 'auth2' || !validNonce(m.nonce) || !verifyAs('edge', edgeKey, this.wisp.id, mine, m.nonce, m.sig)) {
          this.refused('the edge did not prove it holds the pinned key');
          return ws.terminate();
        }
        ws.send(JSON.stringify({ t: 'auth3', sig: signAs('core', coreKey().privateKey, this.wisp.id, mine, m.nonce) }));
        stage = 'ready';
        return;
      }
      if (m?.t !== 'ready') return ws.terminate();
      clearTimeout(authTimer);
      stage = 'up';
      this.becomeUp(ws, m);
    });
    ws.on('pong', () => { this.awaitingPong = false; });
    ws.on('error', () => {});
    ws.on('close', (code) => {
      clearTimeout(authTimer);
      if (this.ws !== ws) return;
      this.ws = null;
      if (stage === 'up') this.becomeDown();
      else if (code === 4401) this.refused('the edge did not accept this core\'s key');
      this.retry(stage === 'up');
    });
  }

  becomeUp(ws, ready) {
    this.up = true;
    this.retryMs = 1000;
    this.failures = 0;
    this.reportedUnreachable = false;
    this.limits = { frames: bucket(...FRAMES), bytes: bucket(...BYTES), dropped: 0, reported: 0 };
    this.wisp.sessionsFromEdge(ready.sessions);
    this.sendApp();
    this.sendGateKeys();
    this.send({ t: 'held.ready', key: sealKey().publicKey });
    this.gateTimer = setInterval(() => this.sendGateKeys(), GATE_KEYS_MS);
    this.awaitingPong = false;
    this.pingTimer = setInterval(() => {
      if (this.awaitingPong) return ws.terminate();
      this.awaitingPong = true;
      ws.ping();
    }, PING_MS);
    this.wisp.log('edge.connected', { detail: this.edge.url }, { wake: false });
  }

  becomeDown() {
    this.up = false;
    clearInterval(this.pingTimer);
    clearInterval(this.gateTimer);
    for (const sock of [...this.tabs.values()]) sock.gone();
    this.inbox.linkGone();
    this.wisp.log('edge.disconnected', { detail: this.edge.url }, { wake: false });
  }

  retry(wasUp) {
    if (this.stopped) return;
    if (!wasUp && ++this.failures >= UNREACHABLE_AFTER && !this.reportedUnreachable) {
      this.reportedUnreachable = true;
      this.wisp.log('edge.unreachable', { detail: `${this.failures} attempts in a row failed: ${this.edge.url}` });
    }
    this.retryTimer = setTimeout(() => this.connect(), wasUp ? 500 : this.retryMs);
    if (!wasUp) this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  refused(detail) {
    if (this.lastRefusal === detail) return;
    this.lastRefusal = detail;
    this.wisp.log('edge.refused', { detail });
  }

  send(msg) {
    if (!this.up || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  sendApp() {
    this.send({ t: 'app', app: this.wisp.meta.app ?? {} });
  }

  async sendGateKeys() {
    if (!this.edge.gateJwks) return;
    try {
      const res = await fetch(this.edge.gateJwks, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.send({ t: 'gate.keys', jwks: await res.json() });
    } catch (err) {
      this.wisp.log('edge.gate', { detail: `could not fetch the gate's keys from ${this.edge.gateJwks}: ${err.message}` });
    }
  }

  fromEdge(raw) {
    const size = raw.length ?? 0;
    if (!this.limits.frames.take() || !this.limits.bytes.take(size)) {
      this.limits.dropped++;
      if (Date.now() - this.limits.reported > 10000) {
        this.limits.reported = Date.now();
        this.wisp.log('edge.throttled', { detail: `the edge sent more than ${FRAMES[0]} frames or ${BYTES[0] >> 20} MB per second; ${this.limits.dropped} frames dropped so far` });
      }
      // A held entry must not be dropped: connecting anew makes the edge send it again.
      if (raw.subarray(0, 11).toString() === '{"t":"held"') this.ws?.terminate();
      return;
    }
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const sock = typeof m.tab === 'string' ? this.tabs.get(m.tab) : null;
    switch (m.t) {
      case 'open': return this.open(m);
      case 'held': if (!this.inbox.receive(m)) this.ws?.terminate(); return;
      case 'session.used': return this.wisp.sessionUsed(m);
      // `at`: when the edge took this in, if it had to hold it while the core was away.
      // (Never later than now: this machine's clock may lag when it has just woken up.)
      case 'frame': if (typeof m.raw === 'string') sock?.emit('message', m.raw, { queuedAt: Number.isInteger(m.at) && m.at > 0 ? Math.min(m.at, Date.now()) : undefined }); return;
      case 'close': sock?.gone(); return;
      case 'pong': sock?.emit('pong'); return;
      case 'session.new': return this.wisp.sessionFromEdge(m);
      case 'log': return this.edgeLog(m);
    }
  }

  edgeLog(m) {
    if (!Object.hasOwn(EDGE_LOGS, m?.type ?? '')) return;
    this.wisp.log(m.type, { detail: String(m.detail ?? '').slice(0, 300), ...(m.identity ? { identity: m.identity } : {}), untrusted: true }, { wake: EDGE_LOGS[m.type] });
  }

  open(m) {
    if (!ID_RE.test(m.tab ?? '') || this.tabs.has(m.tab) || !HASH_RE.test(m.session ?? '') || m.hello?.t !== 'hello') return;
    const session = this.wisp.sessions[m.session];
    if (!session) {
      this.send({ t: 'close', tab: m.tab, code: 4403, reason: 'session unknown' });
      return;
    }
    const sock = new RemoteSocket(this, m.tab);
    this.tabs.set(m.tab, sock);
    this.wisp.attach(sock, { hash: m.session, identity: session.identity });
    sock.emit('message', JSON.stringify(m.hello));
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    const ws = this.ws;
    this.ws = null;
    if (this.up) this.becomeDown();
    ws?.terminate();
  }
}

// A wisp: one backbone (a worker running agent code) plus any number of endpoints
// (browser tabs running agent code), an event log, and the capabilities to join it.
import { Worker } from 'node:worker_threads';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { readJson, writeJson } from '../shared/files.mjs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { describeError } from '../shared/errors.mjs';
import { capError, capOutside } from '../shared/limits.mjs';
import { send as sendPush } from './webpush.mjs';
import { config } from './config.mjs';
import { Taken, isTabId } from './taken.mjs';
import { EdgeLink, checkEdgeConfig } from './edge-link.mjs';

// A silent backbone is noted soon, but wakes the agent only once it has been silent for long.
// On an overloaded machine every backbone stalls for some seconds, up to a minute, and
// recovers; waking all their agents at that moment adds to the load. Settable for tests.
const BACKBONE_SILENT_MS = Number(process.env.MIST_QUIET_BACKBONE_MS ?? 5000);
const BACKBONE_STUCK_MS = Number(process.env.MIST_STUCK_BACKBONE_MS ?? 60000);
const CHECK_MS = 1000;
const DISK_RETRY_MS = 10000;
// How long a tab may be quiet before it is pinged: visible, and hidden (browsers slow the
// timers of hidden tabs). Settable for tests.
const ENDPOINT_SILENT_MS = Number(process.env.MIST_QUIET_VISIBLE_MS ?? 8000);
const HIDDEN_SILENT_MS = Number(process.env.MIST_QUIET_HIDDEN_MS ?? 180000);
const PING_WAIT_MS = 3000;
const NOTIFY_QUIET_MS = 1500;
const NOTIFY_MAX_WAIT_MS = 8000;
const EVAL_TIMEOUT_MS = 10000;
const MAX_EVENTS_IN_MEMORY = 5000;
export const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class Wisp {
  static create(root, id, { notify = null } = {}, push = null) {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, 'wisp.json'), { id, created: new Date().toISOString(), notify, delivered: 0, next: { endpoint: {}, backbone: {} } });
    return new Wisp(root, id, push);
  }

  constructor(root, id, push = null) {
    this.id = id;
    this.webpush = push;
    this.dir = join(root, id);
    for (const d of ['endpoints', 'code/endpoint', 'code/backbone', 'code/standin', 'data']) mkdirSync(join(this.dir, d), { recursive: true });
    this.meta = readJson(join(this.dir, 'wisp.json'));
    this.invites = readJson(join(this.dir, 'invites.json')) ?? {};
    this.sessions = readJson(join(this.dir, 'sessions.json')) ?? {};
    this.backbone = readJson(join(this.dir, 'backbone.json')) ?? { modules: [], status: {} };
    this.subscriptions = readJson(join(this.dir, 'push.json')) ?? [];
    this.taken = new Taken(this);
    this.endpoints = new Map();
    for (const f of readdirSync(join(this.dir, 'endpoints'))) {
      if (!f.endsWith('.json')) continue;
      const ep = readJson(join(this.dir, 'endpoints', f));
      this.endpoints.set(ep.id, ep);
    }
    this.events = existsSync(this.eventsFile)
      ? readFileSync(this.eventsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).slice(-MAX_EVENTS_IN_MEMORY)
      : [];
    this.nextEventId = (this.events.at(-1)?.id ?? 0) + 1;
    this.waiters = new Set();
    this.pending = new Map();
    this.saveTimers = new Map();
    this.notifyState = { timer: null, firstPending: null, running: false, again: false, failures: 0 };
    this.startBackbone();
    this.lastCheck = Date.now();
    this.beatTimer = setInterval(() => this.checkBeats(), CHECK_MS);
    if (this.events.some((e) => e.id > this.meta.delivered && e.wake)) this.pokeNotifier();
    this.link = this.meta.edge ? new EdgeLink(this, this.meta.edge) : null;
  }

  // Text that came from a member's tab is marked, so whoever reads the event treats it as
  // data. Behind an edge that is anyone the edge let in, or the edge itself.
  get untrusted() {
    return this.meta.edge ? { untrusted: true } : {};
  }

  get eventsFile() { return join(this.dir, 'events.jsonl'); }

  // ---- persistence

  save(what, ep) {
    if (this.closed) return;
    const key = ep ? `ep:${ep.id}` : what;
    if (this.saveTimers.has(key)) return;
    this.saveTimers.set(key, setTimeout(() => {
      this.saveTimers.delete(key);
      try {
        if (ep) writeJson(join(this.dir, 'endpoints', `${ep.id}.json`), persistable(ep));
        else writeJson(join(this.dir, `${what}.json`), this.saveable(what));
      } catch (err) {
        this.trouble(err);
        setTimeout(() => this.save(what, ep), DISK_RETRY_MS);
      }
    }, 200));
  }

  // A full disk must not take the host down, with every wisp on it.
  trouble(err) { console.error(`[${this.id}] could not write to the disk: ${err.code ?? err.name}`); }

  saveable(what) {
    return { wisp: this.meta, invites: this.invites, sessions: this.sessions, backbone: this.backbone, push: this.subscriptions }[what];
  }

  flush() {
    for (const [key, t] of this.saveTimers) {
      clearTimeout(t);
      if (key.startsWith('ep:')) {
        const ep = this.endpoints.get(key.slice(3));
        if (ep) writeJson(join(this.dir, 'endpoints', `${ep.id}.json`), persistable(ep));
      } else {
        writeJson(join(this.dir, `${key}.json`), this.saveable(key));
      }
    }
    this.saveTimers.clear();
  }

  // ---- events

  log(type, data = {}, { wake = true } = {}) {
    if (this.closed) return null;
    const own = { id: this.nextEventId++, ts: new Date().toISOString(), type, wake };
    const ev = { ...own, ...data, ...own };
    delete ev.t;
    ev.group = groupKey(ev);
    try { appendFileSync(this.eventsFile, JSON.stringify(ev) + '\n'); } catch (err) { this.trouble(err); }
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS_IN_MEMORY) this.events.splice(0, this.events.length - MAX_EVENTS_IN_MEMORY);
    for (const w of [...this.waiters]) w();
    if (wake) this.pokeNotifier();
    return ev;
  }

  eventsSince(since) {
    if (this.events.length && since < this.events[0].id - 1 && existsSync(this.eventsFile)) {
      return readFileSync(this.eventsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.id > since);
    }
    return this.events.filter((e) => e.id > since);
  }

  waitForEvents(since, ms) {
    const now = this.eventsSince(since);
    if (now.length || ms <= 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(this.eventsSince(since)); };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  // ---- waking the agent: batch, then run the wisp's notify command once per batch, with the
  // undelivered events as a JSON array on stdin. How much of that reaches the agent, and
  // how often, is the command's business.

  pokeNotifier() {
    if (!this.meta.notify) return;
    const s = this.notifyState;
    if (s.running) { s.again = true; return; }
    const now = Date.now();
    s.firstPending ??= now;
    clearTimeout(s.timer);
    const due = Math.min(now + NOTIFY_QUIET_MS, s.firstPending + NOTIFY_MAX_WAIT_MS);
    s.timer = setTimeout(() => this.deliver(), Math.max(0, due - now));
  }

  async deliver() {
    const s = this.notifyState;
    const batch = this.eventsSince(this.meta.delivered);
    if (!batch.some((e) => e.wake)) { s.firstPending = null; return; }
    s.running = true;
    const ok = await runCommand(this.meta.notify, JSON.stringify(batch), {
      MIST_WISP: this.id, MIST_FIRST: String(batch[0].id), MIST_LAST: String(batch.at(-1).id),
    });
    s.running = false;
    if (ok) {
      this.meta.delivered = batch.at(-1).id;
      this.save('wisp');
      s.firstPending = null;
      s.failures = 0;
      if (s.again || this.eventsSince(this.meta.delivered).some((e) => e.wake)) { s.again = false; this.pokeNotifier(); }
    } else {
      s.failures++;
      const wait = Math.min(5000 * 2 ** (s.failures - 1), 300000);
      console.error(`[${this.id}] notify failed (${s.failures}x), retrying in ${wait / 1000}s`);
      s.timer = setTimeout(() => this.deliver(), wait);
    }
  }

  // ---- backbone

  startBackbone() {
    const w = new Worker(new URL('./backbone-runtime.mjs', import.meta.url), {
      workerData: {
        wisp: this.id,
        codeDir: join(this.dir, 'code', 'backbone'),
        dataDir: join(this.dir, 'data'),
        modules: this.backbone.modules,
        endpoints: this.endpointList(),
        emptied: !this.backbone.modules.length && Object.keys(this.meta.next.backbone).length > 0,
      },
    });
    this.worker = w;
    this.taken.given.clear();
    this.link?.inbox.backboneUp();
    this.backboneQuiet = 0; // ms without a heartbeat while the host itself was running
    this.backboneSilent = false;
    this.backboneStuck = false;
    w.on('message', (m) => this.fromBackbone(m));
    w.on('error', (err) => this.log('error', { source: 'backbone', phase: 'fatal', ...describeError(err) }));
    w.on('exit', (code) => {
      if (this.worker !== w) return;
      this.worker = null;
      this.link?.inbox.backboneGone();
      this.log('backbone.exited', { detail: `exit code ${code}` });
    });
  }

  async restartBackbone() {
    const old = this.worker;
    this.worker = null;
    this.link?.inbox.backboneGone();
    await old?.terminate();
    this.startBackbone();
    this.log('backbone.restarted', {}, { wake: false });
  }

  toBackbone(msg) {
    this.worker?.postMessage(msg);
    return Boolean(this.worker);
  }

  fromBackbone(m) {
    this.backboneQuiet = 0;
    if (this.backboneSilent) {
      this.backboneSilent = false;
      this.backboneStuck = false;
      this.log('backbone.responsive', {}, { wake: false });
    }
    switch (m.t) {
      case 'hb': break;
      case 'error': this.log('error', m); break;
      case 'module.status':
        this.backbone.status[m.name] = statusOf(m);
        this.save('backbone');
        if (m.ok) this.link?.inbox.backboneUp();
        break;
      // It may have been the broken one that everything waited for.
      case 'removed': if (this.backbone.modules.length) this.link?.inbox.backboneUp(); break;
      case 'took':
        if (m.ack.startsWith('tab:')) this.taken.took(m);
        else this.link?.inbox.took(m);
        break;
      case 'forward':
        if (this.undelivered(m.from, m.data, 'the backbone has no handler for messages', { asEvent: true })) break;
        if (m.ack?.startsWith('tab:')) this.taken.given.delete(m.ack);
        else this.link?.inbox.notKept(m.ack);
        break;
      case 'forward-join': this.log('endpoint.new', { endpoint: m.endpoint.id, identity: m.endpoint.identity, caps: m.endpoint.caps }); break;
      case 'notify': this.log('notify', { title: m.title, data: m.data, module: m.module }); break;
      case 'send': {
        const ep = this.endpoints.get(m.endpoint);
        if (ep?.socket) sendTo(ep, { t: 'msg', data: m.data, to: m.to });
        else this.log('send.dropped', { endpoint: m.endpoint, detail: 'not connected' }, { wake: false });
        break;
      }
      case 'broadcast':
        for (const ep of this.endpoints.values()) if (ep.socket) sendTo(ep, { t: 'msg', data: m.data, to: m.to });
        break;
      case 'push':
        try { this.push(m.endpoint, m.name, m.code, `backbone:${m.by}`); }
        catch (err) { this.log('error', { source: 'backbone', phase: 'push', module: m.by, ...describeError(err) }); }
        break;
      case 'eval.result': this.settle(m); break;
      case 'pushTo':
        this.pushTo(m.target, m.message).then((result) => this.toBackbone({ t: 'pushTo.result', id: m.id, result }));
        break;
    }
  }

  // ---- push: a backbone notifies people whose tabs are closed

  subscribe(ep, sub) {
    let url;
    try { url = new URL(sub?.endpoint); } catch { return; }
    const allowed = this.webpush?.hosts.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`));
    if (!allowed || (url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname))) {
      this.log('push.refused', { endpoint: ep.id, identity: ep.identity, detail: `push service not allowed: ${url.host}` }, { wake: false });
      return;
    }
    if (typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') return;
    this.subscriptions = this.subscriptions.filter((x) => x.endpoint !== sub.endpoint);
    this.subscriptions.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, identity: ep.identity, endpointId: ep.id, at: new Date().toISOString() });
    this.save('push');
  }

  unsubscribe(endpoint) {
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter((x) => x.endpoint !== endpoint);
    if (this.subscriptions.length !== before) this.save('push');
  }

  // target: a person's name, an endpoint id, or '*'. Resolves to counts, and the reasons of failures.
  async pushTo(target, message) {
    const subs = this.subscriptions.filter((x) => target === '*' || x.endpointId === target || x.identity?.name === target);
    const result = { sent: 0, gone: 0, failed: [] };
    if (!this.webpush) return { ...result, failed: ['push is not set up on this host'] };
    const payload = { title: String(message?.title ?? ''), body: String(message?.body ?? ''), url: message?.url, tag: message?.tag, renotify: message?.renotify };
    await Promise.all(subs.map(async (sub) => {
      const outcome = await sendPush(sub, payload, this.webpush.vapid, this.webpush.subject);
      if (outcome === 'sent') result.sent++;
      else if (outcome === 'gone') { result.gone++; this.unsubscribe(sub.endpoint); }
      else result.failed.push(outcome);
    }));
    if (result.failed.length) this.log('push.failed', { detail: `${result.failed.length} of ${subs.length} to ${target}: ${result.failed[0]}` });
    return result;
  }

  checkBeats() {
    const now = Date.now();
    // A check counts for its second at most. When it comes late, the host itself was held up
    // (load, a sleeping machine) with heartbeats unread: that says nothing of the backbone.
    this.backboneQuiet += Math.min(now - this.lastCheck, CHECK_MS);
    this.lastCheck = now;
    const quiet = `no heartbeat for ${Math.round(this.backboneQuiet / 1000)}s`;
    if (this.worker && !this.backboneSilent && this.backboneQuiet > BACKBONE_SILENT_MS) {
      this.backboneSilent = true;
      this.log('backbone.unresponsive', { detail: quiet }, { wake: false });
    }
    if (this.worker && !this.backboneStuck && this.backboneQuiet > BACKBONE_STUCK_MS) {
      this.backboneStuck = true;
      this.log('backbone.unresponsive', { detail: `${quiet}: stuck?` });
    }
    for (const ep of this.endpoints.values()) {
      if (!ep.socket || ep.silent || ep.asleep || ep.frozen || ep.probing) continue;
      if (now - ep.lastBeat <= (ep.hidden ? HIDDEN_SILENT_MS : ENDPOINT_SILENT_MS)) continue;
      this.probe(ep, now);
    }
  }

  // ---- endpoints

  // A quiet tab is either stuck or at rest. Browsers answer WebSocket pings in their
  // network layer, so a page whose code is stuck in a loop still answers one (measured in
  // Chromium, Firefox and WebKit); a suspended or sleeping page does not. Only the stuck
  // one went wrong. A hidden tab that answers is not taken for stuck: Safari holds back
  // a hidden window's code while its network layer still answers.

  probe(ep, now) {
    const sock = ep.socket;
    const quiet = Math.round((now - ep.lastBeat) / 1000);
    ep.probing = true;
    const onPong = () => {
      clearTimeout(timer);
      ep.probing = false;
      if (ep.socket !== sock || ep.lastBeat >= now) return; // gone, or heard from meanwhile
      if (ep.hidden) {
        ep.asleep = true;
        this.log('endpoint.asleep', { endpoint: ep.id, identity: ep.identity, detail: `hidden, and no heartbeat for ${quiet}s though the page answers pings: the browser is holding its code back` }, { wake: false });
        return;
      }
      ep.silent = true;
      this.log('endpoint.unresponsive', { endpoint: ep.id, identity: ep.identity, detail: `the page answers pings, but its code has sent no heartbeat for ${quiet}s: stuck in a loop?` });
    };
    const timer = setTimeout(() => {
      sock.off('pong', onPong);
      ep.probing = false;
      if (ep.socket !== sock || ep.lastBeat >= now) return; // gone, or heard from meanwhile
      ep.asleep = true;
      this.log('endpoint.asleep', { endpoint: ep.id, identity: ep.identity, detail: `no heartbeat for ${quiet}s and no answer to a ping: suspended, asleep or offline` }, { wake: false });
    }, PING_WAIT_MS);
    sock.once('pong', onPong);
    sock.ping();
  }

  endpointList() {
    return [...this.endpoints.values()].map((ep) => ({
      id: ep.id, identity: ep.identity, caps: ep.caps, connected: Boolean(ep.socket), modules: ep.modules,
    }));
  }

  attach(ws, session) {
    let ep = null;
    const helloTimer = setTimeout(() => ws.close(4400, 'no hello'), 10000);
    ws.on('error', () => {});
    // A cap per connection: a bucket of messages, refilled every second.
    const rate = config.rate;
    let tokens = rate?.burst ?? 0;
    let filled = Date.now();
    ws.on('message', (raw, how) => { // how.queuedAt: from an edge that held the message
      if (rate) {
        const now = Date.now();
        tokens = Math.min(rate.burst, tokens + ((now - filled) / 1000) * rate.perSecond);
        filled = now;
        if (tokens < 1) {
          this.log('endpoint.throttled', { endpoint: ep?.id, identity: session.identity, detail: `over ${rate.perSecond} messages per second (burst ${rate.burst}); connection closed` });
          ws.close(1008, 'too many messages');
          return;
        }
        tokens -= 1;
      }
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (!ep) {
        if (m.t !== 'hello') return;
        clearTimeout(helloTimer);
        ep = this.connectEndpoint(ws, session, m);
        return;
      }
      this.heard(ep);
      this.fromEndpoint(ep, m, how?.queuedAt);
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (!ep || ep.socket !== ws) return;
      ep.socket = null;
      ep.lastSeen = new Date().toISOString();
      this.save(null, ep);
      this.log('endpoint.disconnected', { endpoint: ep.id, identity: ep.identity }, { wake: false });
      this.toBackbone({ t: 'endpoints', endpoints: this.endpointList() });
      this.toBackbone({ t: 'leave', endpoint: summary(ep) });
    });
  }

  connectEndpoint(ws, session, hello) {
    let ep = this.endpoints.get(hello.endpoint);
    // A duplicated tab copies sessionStorage, so two live tabs can claim one endpoint id.
    const isNew = !ep || ep.session !== session.hash || Boolean(ep.socket);
    if (isNew) {
      ep = { id: newId('e'), session: session.hash, identity: session.identity, caps: {}, modules: [], status: {}, created: new Date().toISOString() };
      this.endpoints.set(ep.id, ep);
    }
    ep.socket = ws;
    ep.hidden = Boolean(hello.hidden);
    ep.frozen = false;
    ep.asleep = false;
    ep.caps = hello.caps ?? {};
    ep.lastBeat = Date.now();
    ep.silent = false;
    ep.lastSeen = new Date().toISOString();
    if (isNew) ep.modules = this.runningAlready(hello.running);
    this.save(null, ep);
    sendTo(ep, {
      t: 'welcome',
      endpoint: ep.id,
      identity: ep.identity,
      push: this.webpush ? { key: this.webpush.vapid.publicKey } : null,
      modules: ep.modules.map((m) => ({ ...m, code: this.readCode('endpoint', m.name, m.version) })),
      standin: this.standIn(),
    });
    // A join is the backbone's to report, like a message: the host's own record never wakes
    // anyone. Only a join nobody can handle, because the backbone is down, comes straight.
    this.log('endpoint.connected', { endpoint: ep.id, identity: ep.identity, caps: ep.caps, ...(isNew ? { new: true } : {}) }, { wake: false });
    this.toBackbone({ t: 'endpoints', endpoints: this.endpointList() });
    if (!this.toBackbone({ t: 'join', endpoint: { ...summary(ep), isNew } }) && isNew) {
      this.log('endpoint.new', { endpoint: ep.id, identity: ep.identity, caps: ep.caps, detail: 'backbone not running' });
    }
    return ep;
  }

  // A new tab may run modules already, from the copy a stand-in kept: they are its modules then,
  // as if they had been pushed to it, and the backbone's onJoin finds them in e.modules. Only
  // code that lies here under that number; the hash shows the tab has it, and asks for none.
  runningAlready(list) {
    const known = [];
    for (const m of Array.isArray(list) ? list.slice(0, 50) : []) {
      if (!NAME_RE.test(m?.name ?? '') || !Number.isSafeInteger(m.version) || known.some((k) => k.name === m.name)) continue;
      let code;
      try { code = this.readCode('endpoint', m.name, m.version); } catch { continue; }
      if (hash(code) === m.sha) known.push({ name: m.name, version: m.version });
    }
    return known;
  }

  // How the wisp looks as an app, for its pages here and for its edge. Sharing needs a stand-in:
  // without one no service worker takes the form, and nothing may be laid down on a device.
  appearance() {
    const { share, ...app } = this.meta.app ?? {};
    return { ...app, ...(share?.length && this.meta.standin ? { share } : {}) };
  }

  // What every tab is told with its welcome: the one stand-in this wisp has, or none.
  standIn() {
    const at = this.meta.standin;
    return at ? { ...at, code: this.readCode('standin', at.name, at.version) } : null;
  }

  // A message no backbone code took. On a private network it is an event, with its data. What
  // members of a public wisp say goes into no log and no wake, where it would reach whatever
  // the wake opens: it is kept whole in a file, and the event only names that. False if it
  // could not be kept.
  undelivered(from, data, why, { asEvent = false } = {}) {
    if (!this.meta.edge && asEvent) {
      this.log('message', { ...from, data, ...(why === 'backbone not running' ? { detail: why } : {}) });
      return true;
    }
    const dir = join(this.dir, 'undelivered');
    const id = from.id ?? newId('m');
    const file = join(dir, `${id.replace(/[^\w-]/g, '_')}.json`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ why, at: new Date().toISOString(), from, data }, null, 2), { mode: 0o600 });
    } catch (err) {
      this.trouble(err);
      return false;
    }
    this.log('message.undelivered', { endpoint: from.endpoint, identity: from.identity, file, detail: `message ${id} was not delivered (${why}), see ${file}`, ...this.untrusted });
    return true;
  }

  heard(ep) {
    ep.lastBeat = Date.now();
    if (ep.silent) {
      ep.silent = false;
      this.log('endpoint.responsive', { endpoint: ep.id, identity: ep.identity }, { wake: false });
    }
    if (ep.asleep) {
      ep.asleep = false;
      this.log('endpoint.awake', { endpoint: ep.id, identity: ep.identity }, { wake: false });
    }
  }

  // Whom an entry of the edge's queue is from: the tab if it is open, else what the edge
  // noted of it. Null for a device that has been signed out since.
  heldFrom(tab, { session, endpoint } = {}) {
    const sock = this.link?.tabs.get(tab);
    const live = sock && [...this.endpoints.values()].find((ep) => ep.socket === sock);
    if (live) {
      this.heard(live);
      return { ep: live, session: live.session };
    }
    const s = /^[0-9a-f]{64}$/.test(session ?? '') && Object.hasOwn(this.sessions, session) ? this.sessions[session] : null;
    if (!s) return null;
    const known = this.endpoints.get(endpoint);
    return { ep: known?.session === session ? known : { id: `gone-${tab}`, identity: s.identity }, session };
  }

  fromEndpoint(ep, m, queuedAt) {
    switch (m.t) {
      case 'hb': break;
      case 'visibility': ep.hidden = Boolean(m.hidden); break;
      case 'frozen': ep.frozen = Boolean(m.frozen); break;
      case 'push.subscribe': this.subscribe(ep, m.subscription); break;
      case 'push.unsubscribe': this.unsubscribe(m.endpoint); break;
      case 'error': this.log('error', { ...capError(m), source: 'endpoint', endpoint: ep.id, identity: ep.identity, ...this.untrusted }); break;
      case 'outside': this.outsideCode(ep, capOutside(m)); break;
      case 'module.status': ep.status[m.name] = statusOf(m); this.save(null, ep); break;
      case 'standin.status': ep.standin = { name: String(m.name).slice(0, 64), ...statusOf(m) }; this.save(null, ep); break;
      case 'waiting':
        for (const id of Array.isArray(m.ids) ? m.ids.slice(0, 1000) : []) if (isTabId(id) && this.taken.has(ep.session, id)) this.taken.tell(ep.session, id);
        break;
      case 'msg': {
        const from = { endpoint: ep.id, identity: ep.identity, module: m.module, ...(queuedAt ? { queuedAt } : {}) };
        if (isTabId(m.id)) {
          this.taken.receive(ep, m, (ack) => this.toBackbone({ t: 'msg', ack, from: { ...from, id: m.id }, data: m.data }));
          break;
        }
        if (!this.toBackbone({ t: 'msg', from, data: m.data })) {
          this.undelivered(from, m.data, 'backbone not running', { asEvent: true });
        }
        break;
      }
      case 'eval.result': this.settle(m); break;
    }
  }

  // A tab runs a script from another site. That is allowed, but its answer has the page's
  // full rights, so the agent is woken once for each module and site; later only the log says so.
  outsideCode(ep, what) {
    if (!what) return;
    const known = (this.meta.outside ??= []);
    const key = `${what.module ?? ''} ${what.site}`;
    const first = !known.includes(key) && known.length < 200;
    if (first) {
      known.push(key);
      this.save('wisp');
    }
    this.log('outside.code', {
      ...what, endpoint: ep.id, identity: ep.identity, ...this.untrusted,
      ...(first ? { detail: 'unchecked code with full rights in the page; see Libraries in docs/agents.txt' } : {}),
    }, { wake: first });
  }

  // ---- what the agent can do

  targetsOf(target) {
    if (target === 'backbone' || target === 'stand-in') return null;
    if (target === 'all') return [...this.endpoints.values()];
    const ep = this.endpoints.get(target);
    if (!ep) throw httpError(404, `no endpoint ${target} in wisp ${this.id}`);
    return [ep];
  }

  push(target, name, code, by = 'agent', { days = null } = {}) {
    if (!NAME_RE.test(name)) throw httpError(400, `bad module name ${JSON.stringify(name)}`);
    const kind = target === 'backbone' ? 'backbone' : target === 'stand-in' ? 'standin' : 'endpoint';
    const eps = this.targetsOf(target);
    const at = this.meta.standin;
    if (kind === 'standin' && at && at.name !== name) throw httpError(409, `wisp ${this.id} has the stand-in ${at.name}, and there is only one; remove that first, or push under its name`);
    const keep = Number(days ?? at?.days ?? 30);
    if (kind === 'standin' && !(keep >= 1 && keep <= 365)) throw httpError(400, 'days: 1 to 365');
    const next = (this.meta.next[kind] ??= {});
    const version = (next[name] ?? 0) + 1;
    next[name] = version;
    if (kind === 'standin') this.meta.standin = { name, version, days: keep };
    this.save('wisp');
    mkdirSync(join(this.dir, 'code', kind, name), { recursive: true });
    writeFileSync(join(this.dir, 'code', kind, name, `${version}.mjs`), code);
    if (kind === 'backbone') {
      upsert(this.backbone.modules, name, version);
      this.save('backbone');
      this.toBackbone({ t: 'load', name, version });
    } else if (kind === 'standin') {
      this.tellStandIn();
    } else {
      for (const ep of eps) {
        upsert(ep.modules, name, version);
        this.save(null, ep);
        if (ep.socket) sendTo(ep, { t: 'push', name, version, code });
      }
      this.toBackbone({ t: 'endpoints', endpoints: this.endpointList() });
    }
    this.log('code.pushed', { target, name, version, by }, { wake: false });
    return { target, name, version, ...(kind === 'standin' ? { days: keep } : {}), endpoints: eps?.map((e) => ({ id: e.id, connected: Boolean(e.socket) })) };
  }

  remove(target, name) {
    if (target === 'backbone') {
      this.backbone.modules = this.backbone.modules.filter((m) => m.name !== name);
      delete this.backbone.status[name];
      this.save('backbone');
      this.toBackbone({ t: 'remove', name });
    } else if (target === 'stand-in') {
      if (this.meta.standin?.name !== name) throw httpError(404, `wisp ${this.id} has no stand-in ${name}`);
      delete this.meta.standin;
      this.save('wisp');
      this.tellStandIn();
    } else {
      for (const ep of this.targetsOf(target)) {
        ep.modules = ep.modules.filter((m) => m.name !== name);
        delete ep.status[name];
        this.save(null, ep);
        if (ep.socket) sendTo(ep, { t: 'remove', name });
      }
      this.toBackbone({ t: 'endpoints', endpoints: this.endpointList() });
    }
    this.log('code.removed', { target, module: name }, { wake: false });
  }

  tellStandIn() {
    const standin = this.standIn();
    this.link?.sendApp();
    for (const ep of this.endpoints.values()) {
      if (!standin) delete ep.standin;
      if (ep.socket) sendTo(ep, { t: 'standin', standin });
    }
  }

  forget(id) {
    const ep = this.endpoints.get(id);
    if (!ep) throw httpError(404, `no endpoint ${id} in wisp ${this.id}`);
    if (ep.socket) throw httpError(409, `endpoint ${id} is connected; only an offline endpoint can be forgotten`);
    this.endpoints.delete(id);
    clearTimeout(this.saveTimers.get(`ep:${id}`));
    this.saveTimers.delete(`ep:${id}`);
    rmSync(join(this.dir, 'endpoints', `${id}.json`), { force: true });
    this.toBackbone({ t: 'endpoints', endpoints: this.endpointList() });
    this.log('endpoint.forgotten', { endpoint: id, identity: ep.identity }, { wake: false });
  }

  readCode(kind, name, version) {
    return readFileSync(join(this.dir, 'code', kind, name, `${version}.mjs`), 'utf8');
  }

  versions(kind, name) {
    const d = join(this.dir, 'code', kind, name);
    if (!existsSync(d)) return [];
    return readdirSync(d).map((f) => Number.parseInt(f, 10)).filter(Number.isFinite).sort((a, b) => a - b);
  }

  evaluate(target, code) {
    const id = randomBytes(8).toString('hex');
    if (target === 'backbone') {
      if (!this.worker) throw httpError(409, 'backbone is not running');
    } else if (target === 'stand-in') {
      throw httpError(400, 'the stand-in runs in the tabs: eval in one of them, where ctx.standin is its ctx');
    } else {
      const [ep] = this.targetsOf(target);
      if (!ep.socket) throw httpError(409, `endpoint ${ep.id} is not connected`);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: { name: 'Timeout', message: `no answer within ${EVAL_TIMEOUT_MS / 1000}s (hung, or a long await)` } });
      }, EVAL_TIMEOUT_MS);
      this.pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      if (target === 'backbone') this.toBackbone({ t: 'eval', id, code });
      else sendTo(this.endpoints.get(target), { t: 'eval', id, code });
    });
  }

  settle(m) {
    const done = this.pending.get(m.id);
    if (!done) return;
    this.pending.delete(m.id);
    done({ ok: m.ok, value: m.value, error: m.error });
  }

  async restart(target) {
    if (target === 'backbone') return this.restartBackbone();
    if (target === 'stand-in') throw httpError(400, 'the stand-in runs in the tabs: restart one of them');
    for (const ep of this.targetsOf(target)) if (ep.socket) sendTo(ep, { t: 'reload' });
  }

  overview() {
    return {
      id: this.id,
      notify: this.meta.notify,
      backbone: { running: Boolean(this.worker), responsive: !this.backboneSilent, modules: withStatus(this.backbone.modules, this.backbone.status) },
      endpoints: [...this.endpoints.values()].map((ep) => ({
        id: ep.id, identity: ep.identity, connected: Boolean(ep.socket), responsive: !ep.silent, hidden: Boolean(ep.hidden),
        frozen: Boolean(ep.frozen), asleep: Boolean(ep.asleep),
        lastSeen: ep.lastSeen, caps: ep.caps, modules: withStatus(ep.modules, ep.status), ...(ep.standin ? { standin: ep.standin } : {}),
      })),
      ...(this.meta.standin ? { standin: this.meta.standin } : {}),
      push: Object.entries(Object.groupBy(this.subscriptions, (x) => x.identity?.name ?? x.endpointId)).map(([who, list]) => ({ who, subscriptions: list.length })),
      lastEvent: this.nextEventId - 1,
      delivered: this.meta.delivered,
      ...(this.meta.edge ? { edge: { url: this.meta.edge.url, publicUrl: this.meta.edge.publicUrl, connected: Boolean(this.link?.up) } } : {}),
      ...(this.meta.noticeTo?.length ? { noticeTo: this.meta.noticeTo } : {}),
    };
  }

  // ---- capabilities

  createInvite(identity, ttlMs, { framed = false } = {}) {
    const token = randomBytes(24).toString('base64url');
    const invite = { identity, created: new Date().toISOString(), expires: Date.now() + ttlMs, ...(framed && this.link ? { framed: true } : {}) };
    // Behind an edge the edge redeems invites; it is told only the token's hash.
    if (this.link) {
      if (!this.link.send({ t: 'invite.add', hash: hash(token), ...invite })) throw httpError(503, 'the edge is not connected, so it could not be told about the invite');
      return token;
    }
    this.invites[hash(token)] = invite;
    this.save('invites');
    return token;
  }

  // ---- the edge, for a wisp the open internet reaches

  setEdge(edge) {
    let checked;
    try { checked = checkEdgeConfig(edge); } catch (err) { throw httpError(400, err.message); }
    this.link?.stop();
    this.link = null;
    // Sessions and invites belong to whoever serves the browsers; tabs connected here go.
    this.sessions = {};
    this.invites = {};
    this.save('sessions');
    this.save('invites');
    for (const ep of this.endpoints.values()) ep.socket?.close(4403, checked ? 'moved behind an edge' : 'edge removed');
    if (checked) this.meta.edge = checked;
    else delete this.meta.edge;
    this.save('wisp');
    if (checked) this.link = new EdgeLink(this, checked);
    this.log('edge.set', { detail: checked ? `${checked.url} for ${checked.publicUrl}` : 'off' }, { wake: false });
  }

  // The edge owns sessions; this is the core's copy, for mist sessions and for naming tabs.
  sessionsFromEdge(list) {
    this.sessions = {};
    for (const [h, s] of Object.entries(list ?? {})) {
      if (/^[0-9a-f]{64}$/.test(h)) this.sessions[h] = { identity: s?.identity ?? null, created: String(s?.created ?? ''), ...(s?.used ? { used: String(s.used) } : {}) };
    }
    this.save('sessions');
  }

  sessionUsed(m) {
    const s = /^[0-9a-f]{64}$/.test(m.hash ?? '') && Object.hasOwn(this.sessions, m.hash) ? this.sessions[m.hash] : null;
    if (!s || !Number.isFinite(Date.parse(m.used))) return;
    s.used = new Date(m.used).toISOString();
    this.save('sessions');
  }

  // A device just signed in. That is the one thing a stranger holding a leaked invite would
  // do first, so the people named in noticeTo hear of every one, whatever the backbone does.
  async sessionFromEdge(m) {
    if (!/^[0-9a-f]{64}$/.test(m.hash ?? '')) return;
    const identity = m.identity ?? null;
    this.sessions[m.hash] = { identity, created: String(m.created ?? new Date().toISOString()) };
    this.save('sessions');
    const device = String(m.device ?? '').slice(0, 120) + (m.framed === true ? ', in a viewer pane' : '');
    this.log('session.new', { identity, detail: device, untrusted: true, ...(m.framed === true ? { framed: true } : {}) }, { wake: false });
    const to = this.meta.noticeTo ?? [];
    if (!to.length) {
      this.log('notice.failed', { identity, detail: 'a new device signed in, and no one is set to be told (mist notice)' });
      return;
    }
    const who = identity?.name ?? 'someone';
    const body = `${who} signed in on a new device${device ? `: ${device}` : ''}. If that wasn't them, revoke it.`;
    for (const name of to) {
      const r = await this.pushTo(name, { title: `New device in ${this.id}`, body, tag: `mist-device-${m.hash.slice(0, 12)}` });
      if (!r.sent) this.log('notice.failed', { identity, detail: `could not tell ${name} about ${who}'s new device: ${r.failed[0] ?? 'no push subscription'}` });
    }
  }

  invite(token) {
    const inv = this.invites[hash(token)];
    return inv && inv.expires > Date.now() ? inv : null;
  }

  redeem(token) {
    const h = hash(token);
    const inv = this.invite(token);
    if (!inv) return null;
    delete this.invites[h];
    this.save('invites');
    const secret = randomBytes(32).toString('base64url');
    this.sessions[hash(secret)] = { identity: inv.identity, created: new Date().toISOString() };
    this.save('sessions');
    return { secret, identity: inv.identity };
  }

  session(secret) {
    const h = hash(secret ?? '');
    const s = this.sessions[h];
    if (!s) return null;
    // It ends when it has been unused for so long, not so long after it was made. (Used is
    // noted once a day.)
    if (Date.now() - Date.parse(s.used ?? s.created) > config.sessionDays * 86400000) {
      delete this.sessions[h];
      this.save('sessions');
      return null;
    }
    if (!s.used || Date.now() - Date.parse(s.used) > 86400000) {
      s.used = new Date().toISOString();
      this.save('sessions');
    }
    return { hash: h, identity: s.identity };
  }

  listSessions() {
    return Object.entries(this.sessions).map(([h, s]) => ({
      id: h.slice(0, 12),
      identity: s.identity,
      created: s.created,
      used: s.used ?? null,
      endpoints: [...this.endpoints.values()].filter((e) => e.session === h).map((e) => ({ id: e.id, connected: Boolean(e.socket), lastSeen: e.lastSeen })),
    }));
  }

  // By a session id (or its first 8+ characters) or by an endpoint that uses the session:
  // the device's cookie stops working, and its open tabs are told to stop reconnecting.
  revoke(which) {
    const byEndpoint = this.endpoints.get(which)?.session;
    const matches = byEndpoint ? [byEndpoint] : which.length >= 8 ? Object.keys(this.sessions).filter((h) => h.startsWith(which)) : [];
    if (matches.length !== 1 || !this.sessions[matches[0]]) throw httpError(404, `no single session matches ${which}`);
    const h = matches[0];
    const { identity } = this.sessions[h];
    if (this.link && !this.link.send({ t: 'session.revoke', hash: h })) throw httpError(503, 'the edge is not connected; the session is NOT revoked');
    delete this.sessions[h];
    this.save('sessions');
    for (const ep of this.endpoints.values()) if (ep.session === h) ep.socket?.close(4403, 'session revoked');
    this.log('session.revoked', { identity, detail: h.slice(0, 12) }, { wake: false });
    return { revoked: h.slice(0, 12), identity };
  }

  close({ evict = false } = {}) {
    this.flush();
    this.closed = true;
    clearInterval(this.beatTimer);
    clearTimeout(this.notifyState.timer);
    this.link?.stop();
    const w = this.worker;
    this.worker = null;
    w?.terminate();
    // 4403 tells a tab to stop reconnecting: only for a deleted wisp, never a host restart.
    if (evict) for (const ep of this.endpoints.values()) ep.socket?.close(4403, 'wisp deleted');
  }
}

// Events with equal keys are the same kind of thing (the same error, one tab's messages
// from one module, ...), so whoever reads a batch can fold them together.
function groupKey(e) {
  switch (e.type) {
    case 'error': return `error|${e.source}|${e.module ?? ''}|${e.name}: ${e.message}`;
    case 'outside.code': return `outside.code|${e.module ?? ''}|${e.site}`;
    case 'message': return `message|${e.endpoint}|${e.module ?? ''}`;
    case 'message.undelivered': return `${e.type}|${e.endpoint}`;
    case 'notify': return `notify|${e.module ?? ''}|${e.title}`;
    case 'code.pushed': return `code|${e.target}|${e.name}`;
    case 'code.removed': return `code|${e.target}|${e.module}`;
    case 'endpoint.unresponsive':
    case 'endpoint.responsive': return `${e.type}|${e.endpoint}`;
    default: return e.type;
  }
}

function persistable(ep) {
  const { socket, lastBeat, silent, hidden, frozen, asleep, probing, ...rest } = ep;
  return rest;
}

function summary(ep) {
  return { id: ep.id, identity: ep.identity, caps: ep.caps, modules: ep.modules };
}

function statusOf(m) {
  return { version: m.version, ok: m.ok, phase: m.phase, running: m.running, at: new Date().toISOString() };
}

function withStatus(mods, status) {
  return mods.map((m) => ({ ...m, status: status[m.name] ?? null }));
}

function upsert(list, name, version) {
  const m = list.find((x) => x.name === name);
  if (m) m.version = version;
  else list.push({ name, version });
}

function sendTo(ep, msg) {
  ep.socket.send(JSON.stringify(msg));
}

function newId(prefix) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  return prefix + [...randomBytes(6)].map((b) => alphabet[b % alphabet.length]).join('');
}

function hash(s) {
  return createHash('sha256').update(s).digest('hex');
}

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}


function runCommand(cmd, input, env) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', cmd], { env: { ...process.env, ...env }, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); console.error(`notify: ${e.message}`); resolve(false); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) console.error(`notify exited ${code}: ${err.trim().slice(0, 500)}`);
      resolve(code === 0);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// The core's end of the edge's queue (src/edge/held.mjs): entries arrive in order, each goes
// to the backbone, and only when the backbone has taken it is it noted here, on disk, and
// confirmed to the edge, which then deletes it. What is not confirmed comes again after a
// break; what was noted is skipped. One gap is left: if this process dies after the backbone
// took an entry and before the note, it comes twice. So every message carries `from.id`, and
// a backbone that must not act twice drops an id (or its own message id) it has seen.
import { join } from 'node:path';
import { readJson, writeJson } from '../shared/files.mjs';
import { unseal } from '../shared/seal.mjs';
import { isTabId } from './taken.mjs';

const Q_RE = /^[A-Za-z0-9_-]{22}$/;
const TAB_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KINDS = new Set(['frame', 'log', 'session.new']);
// What else a tab may have said while this host was away, besides messages.
const OTHERS = new Set(['error', 'push.subscribe', 'push.unsubscribe']);
// Bounds on what a captured edge can make this keep.
const QUEUES = 8;
const MOST = { entries: 1000, bytes: 128 * 1024 * 1024 };
// How often one entry is given to a backbone that never finishes with it.
const TRIES = 3;
const RETRY_MS = 5000;

export class HeldInbox {
  constructor(wisp, { key, confirm }) {
    this.wisp = wisp;
    this.key = key;
    this.confirm = confirm;
    this.file = join(wisp.dir, 'held.json');
    this.state = { queues: [], head: null, ...readJson(this.file) };
    this.entries = [];
    this.bytes = 0;
    this.fresh = true; // nothing given to this backbone yet
    this.waiting = false;
    this.gap = null;
    this.deaf = false;
    this.tell = {};
    this.lost = new Set(); // taken, but no one could keep them
    this.unnoted = new Map();
  }

  last(q) { return this.state.queues.find((x) => x.q === q)?.last ?? 0; }

  // False if the link should be made anew: an entry is missing, or the edge sends more than an
  // honest one would.
  receive(m) {
    // What is still coming in over a link that is being cut would jump the gap.
    if (this.deaf) return true;
    this.deaf = !this.accept(m);
    return !this.deaf;
  }

  accept(m) {
    if (!Q_RE.test(m.q ?? '') || !Number.isSafeInteger(m.n) || m.n < 1 || !KINDS.has(m.k) || !Number.isSafeInteger(m.at)
      || !(m.tab === undefined || TAB_RE.test(m.tab)) || typeof (m.s ?? m.p) !== 'string') return true;
    const last = this.last(m.q);
    if (m.n <= last) { this.confirm(m.q, last); return true; }
    const latest = this.entries.findLast((e) => e.q === m.q)?.n ?? last;
    if (m.n <= latest) return true; // on its way to the backbone already
    const size = (m.s ?? m.p).length;
    if (this.entries.length >= MOST.entries || this.bytes + size > MOST.bytes) return false;
    if (m.n > latest + 1) {
      // Perhaps it only got lost on the way: a new link makes the edge send it again. If it
      // is missing then, too, it is gone.
      const gap = `${m.q}:${latest + 1}`;
      if (this.gap !== gap) {
        this.gap = gap;
        return false;
      }
      const [from, to] = [latest + 1, m.n - 1];
      this.wisp.log('queue.gap', { detail: from === to ? `entry ${from} from the edge's queue is missing` : `entries ${from} to ${to} from the edge's queue are missing` });
    }
    this.entries.push({ q: m.q, n: m.n, id: `${m.q}:${m.n}`, k: m.k, tab: m.tab ?? null, at: m.at, late: m.late === 1, s: m.s, p: m.p, size, state: 'new' });
    this.bytes += size;
    this.pump();
    return true;
  }

  pump() {
    for (const e of this.entries) {
      if (e.state !== 'new') continue;
      const take = this.handle(e);
      if (take === 'wait') break;
      e.state = take;
    }
    this.settle();
  }

  // 'taken': done with it. 'given': the backbone has it and will say so. 'wait': not now.
  handle(e) {
    if (e.text === undefined) {
      e.text = e.s === undefined ? e.p : unseal(this.key(), { ...e, wisp: this.wisp.id }, e.s);
      if (e.text === null) return this.count('unreadable', 'could not be opened with this host\'s key and are lost');
      if (e.s === undefined) this.count('unsealed', 'had not been sealed: they lay readable on the edge\'s disk');
      e.s = e.p = undefined;
    }
    let payload;
    try { payload = JSON.parse(e.text); } catch {}
    if (!payload || typeof payload !== 'object') return this.count('unreadable', 'made no sense and are lost');
    if (e.k === 'log') { this.wisp.link?.edgeLog(payload); return 'taken'; }
    if (e.k === 'session.new') { this.wisp.sessionFromEdge(payload); return 'taken'; }
    let frame;
    try { frame = JSON.parse(payload.raw); } catch { return 'taken'; }
    const from = this.wisp.heldFrom(e.tab, payload);
    if (!from) return this.count('refused', 'came from a device that is signed out', { wake: false });
    // An id of the tab's own: it keeps the message until it hears that the backbone took it, and
    // may have sent it before.
    const own = frame?.t === 'msg' && isTabId(frame.id) ? { session: from.session, id: frame.id } : null;
    if (own) {
      if (this.wisp.taken.has(own.session, own.id)) { this.wisp.taken.tell(own.session, own.id); return 'taken'; }
      if (this.entries.some((x) => x !== e && x.own?.id === own.id && x.own.session === own.session)) return 'taken'; // that one will be answered
      e.own = own;
    }
    if (frame?.t !== 'msg') {
      if (OTHERS.has(frame?.t)) this.wisp.fromEndpoint(from.ep, frame);
      return 'taken';
    }
    if (!this.wisp.worker) return this.wait();
    if (this.fresh) {
      // The first one a (new) backbone gets: if it is the same as last time, that one may be
      // what stops it.
      const tries = this.state.head?.id === e.id ? this.state.head.tries + 1 : 1;
      if (tries > TRIES) {
        const kept = this.wisp.undelivered({ endpoint: from.ep.id, identity: from.ep.identity, module: frame.module, id: e.id }, frame.data, `the backbone was given it ${TRIES} times and never finished with it`);
        if (!kept || (own && !this.wisp.taken.note(own.session, own.id))) return this.wait('the disk takes nothing');
        if (own) this.wisp.taken.tell(own.session, own.id);
        return 'taken';
      }
      this.state.head = { id: e.id, tries };
      this.save();
      this.fresh = false;
    }
    this.wisp.toBackbone({
      t: 'msg',
      ack: e.id,
      from: { endpoint: from.ep.id, identity: from.ep.identity, module: frame.module, id: own?.id ?? e.id, ...(e.late ? { queuedAt: Math.min(e.at, Date.now()) } : {}) },
      data: frame.data,
    });
    return 'given';
  }

  // The backbone's answer. refused: one of its modules is not running, so it took nothing.
  took({ ack, refused, slow }) {
    const e = this.entries.find((x) => x.id === ack && x.state === 'given');
    if (!e) return;
    const lost = this.lost.delete(ack);
    if (refused || lost) {
      e.state = 'new';
      this.wait(lost ? 'the disk takes nothing' : undefined);
      return;
    }
    if (slow) this.wisp.log('queue.slow', { detail: 'the backbone\'s handler for a message has not finished after a while; the message counts as taken' });
    if (e.own) {
      if (!this.wisp.taken.note(e.own.session, e.own.id)) { e.state = 'new'; this.wait('the disk takes nothing'); return; }
      this.wisp.taken.tell(e.own.session, e.own.id);
    }
    e.state = 'taken';
    this.settle();
  }

  notKept(id) { if (id) this.lost.add(id); }

  // Entries stay on the edge until there is a backbone to take them.
  wait(reason) {
    if (!this.waiting) {
      this.waiting = true;
      const why = reason ?? (!this.wisp.worker ? 'the backbone is not running'
        : this.wisp.backbone?.modules.length === 0 ? 'the backbone has no module any more'
          : 'a module of the backbone is not running (mist ls)');
      this.wisp.log('queue.waiting', { detail: `messages from members wait on the edge: ${why}` });
    }
    return 'wait';
  }

  settle() {
    const done = new Map();
    while (this.entries[0]?.state === 'taken') {
      const e = this.entries.shift();
      this.bytes -= e.size;
      done.set(e.q, e.n);
    }
    for (const [q, last] of done) {
      this.state.queues = [...this.state.queues.filter((x) => x.q !== q), { q, last }].slice(-QUEUES);
      this.unnoted.set(q, last);
    }
    if (!this.unnoted.size) return;
    // Confirmed once it is noted; if the disk is full, the edge has to keep it a while longer.
    if (!this.save()) {
      clearTimeout(this.again);
      this.again = setTimeout(() => this.settle(), RETRY_MS);
      return;
    }
    for (const [q, last] of this.unnoted) this.confirm(q, last);
    this.unnoted.clear();
  }

  save() {
    try {
      writeJson(this.file, this.state);
      return true;
    } catch (err) {
      this.wisp.trouble(err);
      return false;
    }
  }

  backboneGone() {
    // Handlers run one after the other, so the first unfinished one may be what stopped it.
    const first = this.entries.find((e) => e.state === 'given');
    if (first && this.state.head?.id !== first.id) {
      this.state.head = { id: first.id, tries: 1 };
      this.save();
    }
    for (const e of this.entries) if (e.state === 'given') e.state = 'new';
    this.fresh = true;
  }

  // Started, or a module of it was replaced.
  backboneUp() {
    this.waiting = false;
    this.pump();
  }

  // The edge sends again what it has no confirmation for. What was given to the backbone stays
  // here, also what it has finished with but an earlier one keeps from being confirmed.
  linkGone() {
    this.deaf = false;
    this.entries = this.entries.filter((e) => e.state !== 'new');
    this.bytes = this.entries.reduce((sum, e) => sum + e.size, 0);
  }

  // Told once per kind for whatever comes within a moment, not once per entry.
  count(kind, text, { wake = true } = {}) {
    const t = (this.tell[kind] ??= { n: 0 });
    t.n++;
    t.timer ??= setTimeout(() => {
      delete this.tell[kind];
      this.wisp.log(`queue.${kind}`, { detail: `${t.n} ${t.n === 1 ? 'entry' : 'entries'} from the edge's queue ${text}` }, { wake });
    }, 500);
    return 'taken';
  }
}

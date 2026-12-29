// What members say, until the core has confirmed it. Every message gets a number and goes
// into this queue; it is sent when there is a link, and deleted only once the core says the
// backbone took it. So a link that dies, an edge or a core that restarts loses nothing: what
// was not confirmed is sent again, and the core skips what it already has.
//
// Numbers rise by one within a queue, and a queue lasts as long as this process. The file
// survives it: entries of an earlier queue keep their numbers and go first.
import { openSync, writeSync, fsyncSync, closeSync, fstatSync, ftruncateSync, readFileSync, truncateSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readJson, writeJson } from '../shared/files.mjs';
import { seal, sealKeyFrom } from '../shared/seal.mjs';
import { bucket } from '../shared/limits.mjs';

// Unconfirmed entries on their way at once, so a long queue never floods the core.
const WINDOW = { entries: 100, bytes: 4 * 1024 * 1024 };
const PACE = [300, 1000];
const LATE_MS = 2000;
const REWRITE_AFTER = 200;
const OLD_FRAMES = new Set(['msg', 'error', 'push.subscribe', 'push.unsubscribe']);

export class HeldQueue {
  constructor(dir, cfg) {
    this.cfg = cfg;
    this.file = join(dir, 'queue.jsonl');
    this.stateFile = join(dir, 'queue-state.json');
    this.keyFile = join(dir, 'seal-key.json');
    this.q = randomBytes(16).toString('base64url');
    this.n = 0;
    this.entries = [];
    this.bytes = 0;
    this.sent = 0; // how many of the entries, from the front, are on their way
    this.gone = 0; // confirmed entries still in the file
    this.out = null;
    this.pace = bucket(...PACE);
    const text = readJson(this.keyFile)?.key;
    this.key = text ? sealKeyFrom(text) : null;
    this.state = { dropped: 0, last: null, ...readJson(this.stateFile) };
    this.load();
  }

  // ---- in

  // k: 'frame' (a tab's), 'log' or 'session.new' (the edge's own). False if there is no room.
  add(k, payload, { tab = null, at = Date.now() } = {}) {
    const text = JSON.stringify(payload);
    // With the core there, entries stay for a moment only; a large upload needs the room.
    const room = this.cfg.queueBytes * (this.out ? 2 : 1);
    if (this.entries.length >= this.cfg.queueEntries || (k === 'frame' && this.bytes + text.length * 1.4 > room)) {
      this.state.dropped++;
      this.saveState();
      return false;
    }
    const head = { wisp: this.cfg.wisp, q: this.q, n: this.n + 1, k, tab, at };
    const line = JSON.stringify({ t: 'held', q: head.q, n: head.n, k, ...(tab ? { tab } : {}), at, ...(this.key ? { s: seal(this.key, head, text) } : { p: text }) });
    this.n++;
    const entry = { q: head.q, n: head.n, at, line };
    // With a link it is on its way all the same; without one, unwritten means lost.
    if (!this.append(entry) && !this.out) {
      this.n--;
      this.state.dropped++;
      return false;
    }
    this.entries.push(entry);
    this.bytes += line.length;
    this.pump();
    return true;
  }

  // Without a link an entry must survive a power cut; with one it is on its way already, and
  // the file only has to survive this process.
  append(entry) {
    try {
      const fd = openSync(this.file, 'a', 0o600);
      try {
        const line = Buffer.from(`${entry.line}\n`);
        const { size } = fstatSync(fd);
        // On a nearly full disk only a part may fit, without an error. The next entry must
        // not be glued to it.
        if (this.write(fd, line) < line.length) {
          ftruncateSync(fd, size);
          throw Object.assign(new Error('short write'), { code: 'short write' });
        }
        if (!this.out) fsyncSync(fd);
      } finally { closeSync(fd); }
    } catch (err) {
      this.trouble(err);
      return false;
    }
    if (!this.out) {
      this.state.last = { q: entry.q, n: entry.n };
      this.saveState();
    }
    return true;
  }

  write(fd, line) { return writeSync(fd, line); }

  // Only for noticing what is missing; the messages do not depend on it.
  saveState() {
    try { writeJson(this.stateFile, this.state); } catch (err) { this.trouble(err); }
  }

  // A disk that fails must not take the edge down: what has a link still arrives.
  trouble(err) { console.error(`the queue could not be written: ${err.code ?? err.name}`); }

  // ---- out

  // The core is there and can confirm: everything unconfirmed goes (again), in order.
  linkReady(send, keyText) {
    try {
      this.key = sealKeyFrom(keyText);
      writeJson(this.keyFile, { key: keyText });
    } catch { console.error('the core sent no usable sealing key'); }
    this.out = send;
    this.sent = 0;
    this.pace = bucket(...PACE);
    if (this.state.dropped) {
      const detail = `${this.state.dropped} messages did not fit the queue and were dropped`;
      this.state.dropped = 0;
      this.saveState();
      this.add('log', { type: 'queue.dropped', detail });
    }
    this.pump();
  }

  linkGone() {
    this.out = null;
    this.sent = 0;
    clearTimeout(this.timer);
    if (!this.entries.length) return;
    try {
      const fd = openSync(this.file, 'a', 0o600);
      try { fsyncSync(fd); } finally { closeSync(fd); }
    } catch (err) { this.trouble(err); }
    const { q, n } = this.entries.at(-1);
    this.state.last = { q, n };
    this.saveState();
  }

  pump() {
    if (!this.out) return;
    let bytes = this.entries.slice(0, this.sent).reduce((sum, e) => sum + e.line.length, 0);
    while (this.sent < this.entries.length && this.sent < WINDOW.entries && (this.sent === 0 || bytes < WINDOW.bytes)) {
      if (!this.pace.take()) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.pump(), 50);
        return;
      }
      const e = this.entries[this.sent++];
      bytes += e.line.length;
      // `late`: it had to wait here, so its own time matters more than when it arrives.
      this.out(Date.now() - e.at > LATE_MS ? `${e.line.slice(0, -1)},"late":1}` : e.line);
    }
  }

  // The backbone took everything of this queue up to n.
  confirm(q, n) {
    let sent = this.sent;
    let removed = 0;
    this.entries = this.entries.filter((e, i) => {
      if (e.q !== q || e.n > n) return true;
      if (i < this.sent) sent--;
      this.bytes -= e.line.length;
      removed++;
      return false;
    });
    if (!removed) return;
    this.sent = sent;
    this.gone += removed;
    if (!this.entries.length) {
      try { truncateSync(this.file, 0); } catch (err) { this.trouble(err); }
      this.gone = 0;
      if (this.state.last) {
        this.state.last = null;
        this.saveState();
      }
    } else if (this.gone >= REWRITE_AFTER) this.rewrite();
    this.pump();
  }

  rewrite() {
    this.gone = 0;
    try {
      writeFileSync(`${this.file}.new`, this.entries.map((e) => `${e.line}\n`).join(''), { mode: 0o600 });
      renameSync(`${this.file}.new`, this.file);
    } catch (err) { this.trouble(err); }
  }

  // ---- what an earlier process left

  load() {
    const { last } = this.state;
    let text = '';
    try { text = readFileSync(this.file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const lines = text.split('\n').filter(Boolean);
    const old = [];
    let damaged = 0;
    for (const line of lines) {
      let e;
      // The error would quote the line, so only the count is ever told.
      try { e = JSON.parse(line); } catch { damaged++; continue; }
      if (e?.t !== 'held') { old.push(e); continue; }
      // One the core would not even look at would lie here for ever.
      if (!/^[\w-]{22}$/.test(e.q) || !Number.isSafeInteger(e.n) || !Number.isSafeInteger(e.at) || typeof (e.s ?? e.p) !== 'string') { damaged++; continue; }
      this.entries.push({ q: e.q, n: e.n, at: e.at, line });
      this.bytes += line.length;
    }
    if (damaged) this.add('log', { type: 'queue.damaged', detail: `${damaged} entries of the queue could not be read` });
    const there = Math.max(0, ...this.entries.filter((e) => e.q === last?.q).map((e) => e.n));
    if (last && there < last.n) this.add('log', { type: 'queue.gap', detail: `the queue should end with entry ${last.n}, but ends with ${there || 'nothing'}` });
    if (old.length) this.adopt(old);
    // Only now, with everything in memory: half a line at the end would have the next entry
    // glued to it, and what is damaged would be told again at every start.
    if (damaged || old.length || (text && !text.endsWith('\n'))) this.rewrite();
  }

  // The queue of the first version: tabs opening, speaking and closing, without numbers.
  adopt(old) {
    const tabs = new Map();
    for (const e of old) {
      if (e?.t === 'open') tabs.set(e.tab, e);
      else if (e?.t === 'log' || e?.t === 'session.new') this.add(e.t, e);
      else if (e?.t === 'frame' && tabs.has(e.tab)) {
        let type;
        try { type = JSON.parse(e.raw).t; } catch { continue; }
        const { session, hello } = tabs.get(e.tab);
        if (OLD_FRAMES.has(type)) this.add('frame', { session, endpoint: hello?.endpoint ?? null, raw: e.raw }, { tab: e.tab, at: e.at ?? Date.now() });
      }
    }
  }
}

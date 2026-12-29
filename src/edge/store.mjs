// What the edge keeps on its disk: sessions and invites (hashes only), how the wisp looks
// as an app, and the gate's keys. What members said and the core has not confirmed is in
// held.mjs.
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { readJson, writeJson } from '../shared/files.mjs';

const hash = (s) => createHash('sha256').update(s).digest('hex');

export class EdgeStore {
  constructor(dir, cfg) {
    this.dir = dir;
    this.cfg = cfg;
    this.sessions = readJson(join(dir, 'sessions.json')) ?? {};
    this.invites = readJson(join(dir, 'invites.json')) ?? {};
    this.app = readJson(join(dir, 'app.json')) ?? {};
    this.gateKeys = readJson(join(dir, 'gate-keys.json'));
  }

  save(what) {
    writeJson(join(this.dir, `${what}.json`), { sessions: this.sessions, invites: this.invites, app: this.app, 'gate-keys': this.gateKeys }[what]);
  }

  // ---- invites: the core sends only the hash of the token it hands out

  addInvite(h, identity, expires, framed = false) {
    if (!/^[0-9a-f]{64}$/.test(h ?? '')) return;
    const latest = Date.now() + this.cfg.maxInviteDays * 86400000;
    this.invites[h] = { identity: identity ?? null, created: new Date().toISOString(), expires: Math.min(Number(expires) || 0, latest), ...(framed === true ? { framed: true } : {}) };
    this.save('invites');
  }

  invite(token) {
    const inv = this.invites[hash(token ?? '')];
    return inv && inv.expires > Date.now() ? inv : null;
  }

  redeem(token, gateEmail) {
    const inv = this.invite(token);
    if (!inv) return null;
    delete this.invites[hash(token)];
    this.save('invites');
    const secret = randomBytes(32).toString('base64url');
    const h = hash(secret);
    this.sessions[h] = { identity: inv.identity, created: new Date().toISOString(), ...(gateEmail ? { gate: gateEmail } : {}), ...(inv.framed ? { framed: true } : {}) };
    this.save('sessions');
    return { secret, hash: h, ...this.sessions[h] };
  }

  // ---- sessions

  session(secret, claims) {
    const h = hash(secret ?? '');
    const s = this.sessions[h];
    if (!s) return null;
    // It ends when it has been unused for so long, not so long after it was made.
    if (Date.now() - Date.parse(s.used ?? s.created) > this.cfg.sessionDays * 86400000) {
      delete this.sessions[h];
      this.save('sessions');
      return null;
    }
    // A session made behind the gate works only for the gate identity that made it.
    if (s.gate && s.gate !== claims?.email) return null;
    return { hash: h, identity: s.identity, framed: Boolean(s.framed) };
  }

  // Noted once a day; the date if it is new, for the core to know.
  touch(h) {
    const s = this.sessions[h];
    if (!s || (s.used && Date.now() - Date.parse(s.used) < 86400000)) return null;
    s.used = new Date().toISOString();
    this.save('sessions');
    return s.used;
  }

  revoke(h) {
    if (!this.sessions[h]) return false;
    delete this.sessions[h];
    this.save('sessions');
    return true;
  }

  sessionList() {
    return Object.fromEntries(Object.entries(this.sessions).map(([h, s]) => [h, { identity: s.identity, created: s.created, ...(s.used ? { used: s.used } : {}) }]));
  }

  setApp(app) {
    this.app = app && typeof app === 'object' ? app : {};
    this.save('app');
  }

  setGateKeys(jwks) {
    this.gateKeys = jwks;
    this.save('gate-keys');
  }
}

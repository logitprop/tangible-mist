// Messages that a tab's stand-in keeps on its device until the backbone has them carry an id of
// the tab's making. Here is remembered which of them the backbone took, on disk: a device that
// never heard of it sends one again, perhaps days later, and it must not count twice.
import { join } from 'node:path';
import { readJson, writeJson } from '../shared/files.mjs';

const MOST = 2000;

// An id made by a tab's stand-in; other messages have none.
export const isTabId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{10,64}$/.test(id);

export class Taken {
  constructor(wisp) {
    this.wisp = wisp;
    this.file = join(wisp.dir, 'taken.json');
    this.ids = new Set(readJson(this.file) ?? []);
    this.given = new Map(); // what the backbone has and has not finished with: ack -> [session, id]
  }

  // One person's ids say nothing about another's.
  key(session, id) { return `${String(session).slice(0, 16)}:${id}`; }

  has(session, id) { return this.ids.has(this.key(session, id)); }

  // False if it could not be noted: then the device must go on keeping it.
  note(session, id) {
    const key = this.key(session, id);
    if (this.ids.has(key)) return true;
    this.ids.add(key);
    if (this.ids.size > MOST) this.ids.delete(this.ids.values().next().value);
    try {
      writeJson(this.file, [...this.ids]);
      return true;
    } catch (err) {
      this.ids.delete(key);
      this.wisp.trouble(err);
      return false;
    }
  }

  // Every open tab of that device hears it: they share what is kept there.
  tell(session, id) {
    for (const ep of this.wisp.endpoints.values()) {
      if (ep.socket && ep.session === session) ep.socket.send(JSON.stringify({ t: 'took', id }));
    }
  }

  // From a tab connected here, without an edge in between. True if there is nothing (more) to
  // do with it. While the backbone is not running it stays on the device, which asks again.
  receive(ep, m, give) {
    if (this.has(ep.session, m.id)) { this.tell(ep.session, m.id); return; }
    const ack = `tab:${this.key(ep.session, m.id)}`;
    if (this.given.has(ack) || !this.wisp.worker) return;
    this.given.set(ack, [ep.session, m.id]);
    give(ack);
  }

  took({ ack, refused }) {
    const [session, id] = this.given.get(ack) ?? [];
    if (!this.given.delete(ack) || refused) return;
    if (this.note(session, id)) this.tell(session, id);
  }
}

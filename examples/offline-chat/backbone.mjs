// A small chat that also opens and takes messages while this backbone is away: the board draws,
// the stand-in (stand-in.mjs) answers in this one's place on each device.
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export default function mount(ctx) {
  const file = join(ctx.dir, 'chat.json');
  const list = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];

  ctx.onMessage((data, from) => {
    if (data.load) ctx.send(from.endpoint, { list: list.slice(-200) });
    if (typeof data.say !== 'string') return;
    // The same id each time a message is sent again: after a crash one can come twice.
    if (list.some((m) => m.id === from.id)) return;
    // When it was written, which may be long before it got here; a device's clock can be wrong.
    const at = Math.min(Number(data.at) || Date.now(), Date.now());
    const m = { id: from.id, who: from.identity?.name ?? '?', text: data.say.slice(0, 4000), at };
    list.push(m);
    writeFileSync(`${file}.tmp`, JSON.stringify(list));
    renameSync(`${file}.tmp`, file);
    ctx.broadcast({ add: m });
  });

  // Every new tab gets the board as it is now, also one that has opened from its device's copy:
  // until then it runs that, and the same code is not mounted twice.
  ctx.onJoin((tab) => {
    if (tab.isNew) ctx.push(tab.id, 'board', readFileSync(join(ctx.dir, 'board.mjs'), 'utf8'));
  });
}

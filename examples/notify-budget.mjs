#!/usr/bin/env node
// A notify command that keeps what reaches the agent under a character budget.
//
//   mist wisp demo --notify 'node examples/notify-budget.mjs --state ~/.mist-notify \
//       --rate 60 --burst 12000 --overhead 300 -- <command that wakes the agent>'
//
// The host hands it each batch as a JSON array on stdin. It renders the events one per
// line and pipes that to the command after `--` (run by /bin/sh, with MIST_TITLE set),
// paying from a bucket of characters: the bucket holds --burst, refills at --rate per
// second, and each send costs its length plus --overhead, a flat fee for what the
// receiving harness adds to every message. When the batch costs more than the bucket
// holds, it sends one line per group of alike events instead; the full events stay in
// the host's event log, and the message says how to read them. Wakes themselves are
// never held back. The bucket may go into debt; later batches are folded until it
// refills.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { formatEvent } from '../src/host/format.mjs';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const opts = {};
for (let i = 0; i < (sep < 0 ? argv.length : sep); i += 2) opts[argv[i].replace(/^--/, '')] = argv[i + 1];
const command = sep < 0 ? '' : argv.slice(sep + 1).join(' ');
if (!command || !opts.state) {
  console.error('usage: notify-budget.mjs --state <dir> [--rate 60] [--burst 12000] [--overhead 300] -- <command>');
  process.exit(2);
}
const rate = Number(opts.rate ?? 60);
const burst = Number(opts.burst ?? 12000);
const overhead = Number(opts.overhead ?? 300);
const wisp = process.env.MIST_WISP ?? 'wisp';

const events = JSON.parse(readFileSync(0, 'utf8'));
const dir = join(opts.state, wisp);
mkdirSync(dir, { recursive: true });
const bucketFile = join(dir, 'bucket.json');
const now = Date.now() / 1000;
let saved = { level: burst, at: now };
try { saved = JSON.parse(readFileSync(bucketFile, 'utf8')); } catch {}
const level = Math.min(burst, saved.level + (now - saved.at) * rate);

const wakes = events.filter((e) => e.wake);
const kinds = [...new Set(wakes.map((e) => e.type))].join(', ');
const range = `#${events[0].id}-#${events.at(-1).id}`;
const more = `mist events ${wisp} --since ${events[0].id - 1} --json`;
const fits = (text) => text.length + overhead <= level;

let title = `${wisp}: ${wakes.length} event${wakes.length === 1 ? '' : 's'} (${kinds})`;
let body = [`Wisp ${wisp}, events ${range}.`, ...events.map((e) => formatEvent(e, { maxData: Infinity })), '', `As JSON: ${more}`].join('\n');
if (!fits(body)) {
  const groups = new Map();
  for (const e of events) {
    if (!groups.has(e.group)) groups.set(e.group, []);
    groups.get(e.group).push(e);
  }
  const line = (g) => `${String(g.length).padStart(3)}× ${formatEvent(g.at(-1), { maxData: 160, stackLines: 0 }).replace(/^#\d+ \S+ /, '')}`;
  title = `${wisp}: ${wakes.length} events, folded (${kinds})`;
  body = [
    `Wisp ${wisp}, events ${range}, folded into ${groups.size} groups to stay under the character budget; the latest of each group is shown. Every event in full: ${more}`,
    ...[...groups.values()].map(line),
  ].join('\n');
  if (!fits(body)) {
    const counts = new Map();
    for (const e of events) counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
    body = `Wisp ${wisp}, events ${range}, counted only (character budget spent): ${[...counts].map(([t, n]) => `${n}× ${t}`).join(', ')}. In full: ${more}`;
  }
}

const child = spawn('/bin/sh', ['-c', command], { env: { ...process.env, MIST_TITLE: title }, stdio: ['pipe', 'inherit', 'inherit'] });
child.stdin.on('error', () => {});
child.stdin.end(body + '\n');
child.on('close', (code) => {
  if (code === 0) writeFileSync(bucketFile, JSON.stringify({ level: level - body.length - 1 - overhead, at: now }));
  process.exit(code ?? 1);
});

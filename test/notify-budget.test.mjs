import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'mist-budget-'));
const out = join(dir, 'out.txt');
const sink = `printf '%s\\n' "$MIST_TITLE" > '${out}'; cat >> '${out}'`;
const run = (events, args, cmd = sink) => spawnSync(process.execPath,
  ['examples/notify-budget.mjs', '--state', join(dir, 'state'), ...args, '--', cmd],
  { input: JSON.stringify(events), env: { ...process.env, MIST_WISP: 'h' }, encoding: 'utf8' });
const msg = (id, say) => ({ id, ts: new Date().toISOString(), type: 'notify', wake: true, module: 'relay', title: 'Bo via chat', data: { say }, group: 'notify|relay|Bo via chat' });
const bucket = () => JSON.parse(readFileSync(join(dir, 'state', 'h', 'bucket.json'), 'utf8'));

test.after(() => rmSync(dir, { recursive: true, force: true }));

test('under budget, every event goes out whole, however long', () => {
  const long = 'x'.repeat(900);
  assert.equal(run([msg(1, long)], ['--burst', '5000', '--overhead', '100']).status, 0);
  const text = readFileSync(out, 'utf8');
  assert.match(text, /^h: 1 event \(notify\)/);
  assert.ok(text.includes(long));
  assert.ok(bucket().level < 5000 - 900 - 100);
});

test('over budget, alike events fold into one line per group, and the bucket persists', () => {
  const many = Array.from({ length: 30 }, (_, i) => msg(10 + i, `message number ${i} ${"y".repeat(200)}`));
  assert.equal(run(many, ['--burst', '5000', '--overhead', '100', '--rate', '0']).status, 0);
  const text = readFileSync(out, 'utf8');
  assert.match(text, /folded/);
  assert.match(text, / 30× notify backbone relay: Bo via chat .*message number 29/);
  assert.match(text, /mist events h --since 9 --json/);
  assert.doesNotMatch(text, /message number 3\b/);
});

test('with the budget spent, only counts go out; a refilled bucket sends whole events again', () => {
  writeFileSync(join(dir, 'state', 'h', 'bucket.json'), JSON.stringify({ level: -50000, at: Date.now() / 1000 }));
  assert.equal(run([msg(50, 'a'), msg(51, 'b')], ['--burst', '5000', '--rate', '0']).status, 0);
  assert.match(readFileSync(out, 'utf8'), /counted only .*2× notify/);
  writeFileSync(join(dir, 'state', 'h', 'bucket.json'), JSON.stringify({ level: -50000, at: Date.now() / 1000 - 3600 }));
  assert.equal(run([msg(52, 'c')], ['--burst', '5000', '--rate', '20']).status, 0);
  assert.match(readFileSync(out, 'utf8'), /^h: 1 event/);
});

test('a failed send is not charged, and its exit code reaches the host', () => {
  writeFileSync(join(dir, 'state', 'h', 'bucket.json'), JSON.stringify({ level: 4000, at: Date.now() / 1000 }));
  assert.equal(run([msg(60, 'z')], ['--burst', '5000', '--rate', '0'], 'cat > /dev/null; exit 3').status, 3);
  assert.equal(bucket().level, 4000);
});

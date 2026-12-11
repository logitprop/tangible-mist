import { readFileSync, writeFileSync, renameSync } from 'node:fs';

export function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

// Written aside and renamed, so a crash never leaves half a file.
export function writeJson(file, value) {
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file}.tmp`, file);
}

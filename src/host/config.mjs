import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const port = Number(process.env.MIST_PORT ?? 5281);

export const config = {
  stateDir: process.env.MIST_STATE ?? fileURLToPath(new URL('../../var/', import.meta.url)),
  port,
  bind: process.env.MIST_BIND ?? '127.0.0.1',
  publicUrl: (process.env.MIST_PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/$/, ''),
  apiUrl: (process.env.MIST_URL ?? `http://127.0.0.1:${port}`).replace(/\/$/, ''),
};

export function agentToken({ create = false } = {}) {
  const file = join(config.stateDir, 'agent-token');
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code !== 'ENOENT' || !create) throw err;
  }
  mkdirSync(config.stateDir, { recursive: true });
  const token = randomBytes(32).toString('base64url');
  writeFileSync(file, token + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

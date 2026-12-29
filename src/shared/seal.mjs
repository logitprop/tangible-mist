// What the edge holds for the core lies on a disk that strangers' machines and backups may
// see, so each entry is sealed to a key only the core has. The edge can never read back
// what it wrote. Per entry: a fresh X25519 key, HKDF-SHA256 over the shared secret with both
// public keys, AES-256-GCM. What stays readable is bound to the sealed part, so an entry
// cannot be altered, moved to another place, another queue or another wisp unnoticed.
//
//   sealed = version (1 byte) || fresh public key (32) || ciphertext || tag (16), base64url
import { createPublicKey, generateKeyPairSync, diffieHellman, hkdfSync, createCipheriv, createDecipheriv } from 'node:crypto';

const VERSION = 1;
// Every entry has a key of its own, so one fixed nonce never meets the same key twice.
const NONCE = Buffer.alloc(12);

const rawOf = (publicKey) => Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');

export function sealKeyFrom(text) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text ?? '')) throw new Error('a sealing key is 43 base64url characters');
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: text }, format: 'jwk' });
}

function entryKey(shared, fresh, core) {
  if (shared.every((b) => b === 0)) throw new Error('unusable public key');
  return Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.concat([Buffer.from('tangible-mist held v1\n'), fresh, core]), 32));
}

// The readable part of an entry, as both ends spell it.
const bound = (h) => Buffer.from(JSON.stringify([VERSION, h.wisp, h.q, h.n, h.k, h.tab ?? '', h.at]));

export function seal(corePublic, head, text) {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const fresh = rawOf(publicKey);
  const key = entryKey(diffieHellman({ privateKey, publicKey: corePublic }), fresh, rawOf(corePublic));
  const c = createCipheriv('aes-256-gcm', key, NONCE);
  c.setAAD(bound(head));
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), fresh, body, c.getAuthTag()]).toString('base64url');
}

// The text, or null: for another key, altered, or not ours at all. Never says why.
export function unseal({ privateKey, publicKey }, head, sealed) {
  try {
    const b = Buffer.from(sealed, 'base64url');
    if (b.length < 49 || b[0] !== VERSION) return null;
    const fresh = b.subarray(1, 33);
    const key = entryKey(diffieHellman({ privateKey, publicKey: sealKeyFrom(fresh.toString('base64url')) }), fresh, Buffer.from(publicKey, 'base64url'));
    const d = createDecipheriv('aes-256-gcm', key, NONCE);
    d.setAAD(bound(head));
    d.setAuthTag(b.subarray(b.length - 16));
    return Buffer.concat([d.update(b.subarray(33, b.length - 16)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// The link between a wisp's core and its edge: both ends hold an Ed25519 key pair and
// know only the other's public half. Each signs both nonces, the wisp and its own role,
// so neither signature can be replayed, reflected, or used for another wisp.
//
//   core -> edge   { t: 'auth1', wisp, nonce: c }
//   edge -> core   { t: 'auth2', nonce: e, sig: edge's signature }   core checks it FIRST
//   core -> edge   { t: 'auth3', sig: core's signature }             edge checks it
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';

export const NONCE_BYTES = 32;

export function loadOrCreateKey(file, type = 'ed25519') {
  let privateKey;
  try {
    privateKey = createPrivateKey(readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    mkdirSync(dirname(file), { recursive: true });
    ({ privateKey } = generateKeyPairSync(type));
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: 'jwk' }).x };
}

// A public key as printed by `mist edge-key` / `mist core-key`: 43 base64url characters.
export function publicKeyFrom(text) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text ?? '')) throw new Error('a link public key is 43 base64url characters');
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: text }, format: 'jwk' });
}

export function nonce() {
  return randomBytes(NONCE_BYTES).toString('base64url');
}

export function validNonce(n) {
  return typeof n === 'string' && /^[A-Za-z0-9_-]{43}$/.test(n);
}

function transcript(role, wisp, coreNonce, edgeNonce) {
  return Buffer.from(`tangible-mist link v1\n${role}\n${wisp}\n${coreNonce}\n${edgeNonce}`);
}

export function signAs(role, privateKey, wisp, coreNonce, edgeNonce) {
  return sign(null, transcript(role, wisp, coreNonce, edgeNonce), privateKey).toString('base64url');
}

export function verifyAs(role, publicKey, wisp, coreNonce, edgeNonce, sig) {
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sig)) return false;
  try {
    return verify(null, transcript(role, wisp, coreNonce, edgeNonce), publicKey, Buffer.from(sig, 'base64url'));
  } catch {
    return false;
  }
}

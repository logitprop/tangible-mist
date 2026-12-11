// Web Push from the host, with node:crypto only: the message encryption of RFC 8291
// (aes128gcm) and the VAPID identification of RFC 8292. Checked against RFC 8291's own
// worked example in test/webpush.test.mjs.
import { createECDH, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign, createCipheriv } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s).replace(/\s+/g, ''), 'base64url');
const RECORD_SIZE = 4096;

export function encrypt(payload, subscription, { asPrivate, salt } = {}) {
  const uaPublic = unb64u(subscription.keys.p256dh);
  const authSecret = unb64u(subscription.keys.auth);
  const ecdh = createECDH('prime256v1');
  if (asPrivate) ecdh.setPrivateKey(asPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  salt ??= randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

// The host's VAPID key pair, made on first use and kept in the state directory.
export function vapidKeys(file) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    return { ...saved, key: createPrivateKey({ key: saved.jwk, format: 'jwk' }) };
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey();
  const jwk = { kty: 'EC', crv: 'P-256', d: b64u(ecdh.getPrivateKey()), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) };
  const saved = { publicKey: b64u(pub), jwk };
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  chmodSync(file, 0o600);
  return { ...saved, key: createPrivateKey({ key: jwk, format: 'jwk' }) };
}

export function vapidHeader(endpoint, vapid, subject, now = Date.now()) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const signature = sign('sha256', Buffer.from(`${head}.${claims}`), { key: vapid.key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64u(signature)}, k=${vapid.publicKey}`;
}

// Resolves to 'sent', 'gone' (the subscription no longer exists: drop it) or 'failed: …'.
export async function send(subscription, payload, vapid, subject, { ttl = 24 * 3600, urgency = 'high' } = {}) {
  let res;
  try {
    res = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        authorization: vapidHeader(subscription.endpoint, vapid, subject),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(ttl),
        urgency,
      },
      body: encrypt(JSON.stringify(payload), subscription),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    return `failed: ${err.message}`;
  }
  if (res.status === 404 || res.status === 410) return 'gone';
  if (res.ok) return 'sent';
  return `failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`;
}

export const publicKeyOf = (jwk) => createPublicKey({ key: jwk, format: 'jwk' });

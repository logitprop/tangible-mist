import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { encrypt, vapidHeader } from '../src/host/webpush.mjs';

const u = (s) => Buffer.from(s.replace(/\s+/g, ''), 'base64url');

// RFC 8291, section 5 and Appendix A: inputs, the 86-octet header and the ciphertext.
test('encryption reproduces RFC 8291\'s worked example byte for byte', () => {
  const body = encrypt(u('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24'), {
    keys: {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'.replace(/\s+/g, ''),
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    },
  }, { asPrivate: u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), salt: u('DGv6ra1nlYgDCS1FRnbzlw') });
  const header = u('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z 9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml mlMoZIIgDll6e3vCYLocInmYWAmS6Tlz AC8wEqKK6PBru3jl7A8');
  const ciphertext = u('8pfeW0KbunFT06SuDKoJH9Ql87S1QUrd irN6GcG7sFz1y1sqLgVi1VhjVkHsUoEs bI_0LpXMuGvnzQ');
  assert.equal(header.length, 86);
  assert.deepEqual(body, Buffer.concat([header, ciphertext]));
});

test('the VAPID token is ES256-signed for the push service\'s origin', () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey();
  const jwk = { kty: 'EC', crv: 'P-256', d: ecdh.getPrivateKey().toString('base64url'), x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') };
  const vapid = { publicKey: pub.toString('base64url'), jwk, key: createPrivateKey({ key: jwk, format: 'jwk' }) };
  const h = vapidHeader('https://push.example.net/send/abc', vapid, 'https://host.example', 0);
  const [, t, k] = /^vapid t=([^,]+), k=(.+)$/.exec(h);
  assert.equal(k, vapid.publicKey);
  const [head, claims, sig] = t.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), { aud: 'https://push.example.net', exp: 12 * 3600, sub: 'https://host.example' });
  const { x, y } = jwk;
  assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), { key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x, y }, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
});

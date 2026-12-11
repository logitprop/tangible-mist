// An access gate in front of the edge (Cloudflare Access, for one): it signs a token for
// each request it lets through. The edge checks that token itself on every request, so a
// route around the gate gets nowhere. The edge has no way out to fetch the gate's keys:
// its core fetches them and sends them over the link.
import { createPublicKey, verify } from 'node:crypto';

const SKEW_S = 60;

export function createGate({ issuer, audience, header = 'cf-access-jwt-assertion' }) {
  let keys = new Map();
  return {
    header,
    get ready() { return keys.size > 0; },
    setKeys(jwks) {
      const next = new Map();
      for (const k of jwks?.keys ?? []) {
        if (k?.kty !== 'RSA' || typeof k.kid !== 'string') continue;
        try { next.set(k.kid, createPublicKey({ key: { kty: 'RSA', n: k.n, e: k.e }, format: 'jwk' })); } catch {}
      }
      if (next.size) keys = next;
      return next.size;
    },
    // The verified claims, or null.
    check(req, now = Date.now() / 1000) {
      const token = req.headers[header];
      return typeof token === 'string' ? verifyJwt(token, keys, { issuer, audience, now }) : null;
    },
  };
}

export function verifyJwt(token, keys, { issuer, audience, now }) {
  const parts = token.split('.');
  if (parts.length !== 3 || token.length > 16384) return null;
  let head, claims;
  try {
    head = JSON.parse(Buffer.from(parts[0], 'base64url'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  } catch {
    return null;
  }
  if (head?.alg !== 'RS256' || !keys.has(head.kid)) return null;
  let ok = false;
  try {
    ok = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), keys.get(head.kid), Buffer.from(parts[2], 'base64url'));
  } catch {
    return null;
  }
  if (!ok || claims?.iss !== issuer) return null;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(audience)) return null;
  if (typeof claims.exp !== 'number' || claims.exp < now - SKEW_S) return null;
  if (typeof claims.nbf === 'number' && claims.nbf > now + SKEW_S) return null;
  return claims;
}

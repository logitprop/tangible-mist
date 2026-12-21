// What the host and the edge both answer browsers with: the fixed files, plain pages, a
// wisp's app manifest and icon, and the small HTTP helpers around them.
import { readFileSync } from 'node:fs';

export const FRAMEWORK_FILES = {
  'boot.js': new URL('../client/boot.js', import.meta.url),
  'errors.mjs': new URL('../shared/errors.mjs', import.meta.url),
};
export const SERVICE_WORKER = new URL('../client/sw.js', import.meta.url);

// The policy of a wisp page on the open internet. Agent code is the point, so eval and
// blob modules are allowed; everything is same-origin, and nothing may frame the page.
// What the page builds itself (blob: and data: URLs) may be a stylesheet, a font, an image
// or a sound: inline styles are allowed anyway, so that adds no power.
export const PUBLIC_CSP = "default-src 'self'; script-src 'self' blob: 'unsafe-eval'; style-src 'self' 'unsafe-inline' blob: data:; "
  + "img-src 'self' data: blob:; media-src 'self' blob: data:; font-src 'self' blob: data:; connect-src 'self'; "
  + "object-src 'none'; worker-src 'self' blob:; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

// Where no such policy holds, modules may import from anywhere. This one blocks nothing: it
// makes the browser tell the page of each script from another site, the page tells the
// host, and the agent hears of it (outside.code).
export const WATCH_SCRIPTS = "script-src 'self' blob: data: 'unsafe-inline' 'unsafe-eval'";

// The same policy with another frame-ancestors list.
export function framedBy(csp, ancestors) {
  return csp.replace(/frame-ancestors [^;]*/, `frame-ancestors ${ancestors}`);
}

export function script(res, file) {
  res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
  res.end(readFileSync(file));
}

// The wisp page gets the full policy; every other page needs no script at all.
export function page(res, status, title, body, { bare = false, head = '', shell = false, csp = null, frameAncestors = "'none'", headers = {} } = {}) {
  const policy = shell
    ? (csp ?? `frame-ancestors ${frameAncestors}`)
    : `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors ${frameAncestors}`;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': policy, ...headers,
  });
  const style = bare ? '' : '<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem}</style>';
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${head}${style}</head><body>${body}</body></html>`);
}

export function shellBody() {
  return '<script type="module" src="/_/boot.js"></script>';
}

export function shellHead(id, app, { credentials = false } = {}) {
  const base = `/w/${encodeURIComponent(id)}/`;
  return `<link rel="manifest" href="${base}manifest.webmanifest"${credentials ? ' crossorigin="use-credentials"' : ''}><link rel="icon" href="${base}icon.svg">`
    + `<meta name="theme-color" content="${esc(appOf(id, app).color)}">`;
}

export function joinPage(id, identity) {
  const who = identity?.name ? ` as <b>${esc(identity.name)}</b>` : '';
  return `<p>You've been invited to <b>${esc(id)}</b>${who}.</p>
         <form method="post"><button style="font:inherit;padding:.5em 1.2em">Join</button></form>
         <p style="color:#888;font-size:.85em">The link works once. Joining runs code chosen by the wisp's agent in this tab.</p>`;
}

// Each wisp installs as its own app: its scope is the wisp's path, so apps of one host
// do not overlap, and the wisp cookie (path-scoped the same way) works inside it.
export function appOf(id, app) {
  const hue = [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  return { name: id, color: `hsl(${hue} 55% 42%)`, ...app };
}

export function manifest(id, app) {
  const base = `/w/${encodeURIComponent(id)}/`;
  const a = appOf(id, app);
  return {
    id: base,
    name: a.name,
    short_name: a.shortName ?? a.name,
    start_url: base,
    scope: base,
    display: 'standalone',
    theme_color: a.color,
    background_color: a.background ?? '#ffffff',
    icons: [{ src: `${base}icon.svg`, sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
  };
}

export function sendManifest(res, id, app) {
  res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-cache' });
  res.end(JSON.stringify(manifest(id, app)));
}

export function sendIcon(res, id, app) {
  res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-cache', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
  res.end(app?.icon ?? defaultIcon(id, app));
}

function defaultIcon(id, app) {
  const a = appOf(id, app);
  const letter = esc([...a.name][0]?.toUpperCase() ?? '?');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="${esc(a.color)}"/>`
    + `<text x="256" y="256" dy=".35em" text-anchor="middle" font-family="-apple-system,system-ui,sans-serif" font-size="280" font-weight="600" fill="#fff">${letter}</text></svg>`;
}

export function sessionCookie(secret, path, maxAgeSeconds, sameSite) {
  return `mist=${secret}; Path=${path}; HttpOnly; Max-Age=${maxAgeSeconds}; ${sameSite}`;
}

export function cookie(req) {
  const m = /(?:^|;\s*)mist=([^;]+)/.exec(req.headers.cookie ?? '');
  return m ? m[1] : null;
}

export function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body, null, 2) + '\n');
}

export function redirect(res, location, status = 301) {
  res.writeHead(status, { location });
  res.end();
}

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function pathParts(url) {
  return new URL(url, 'http://x').pathname.split('/').filter(Boolean).map((p) => {
    try { return decodeURIComponent(p); } catch { return '\u0000'; }
  });
}

export async function text(req, limit = 4 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function json(req) {
  const t = await text(req);
  if (!t) return {};
  try { return JSON.parse(t); } catch { throw Object.assign(new Error('body must be JSON'), { status: 400 }); }
}

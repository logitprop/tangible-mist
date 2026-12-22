// Libraries the host and the edge serve themselves, so that a module needs no outside
// server: whatever a page imports runs with the page's full rights. post-html is this
// repo's own; the others are ordinary dependencies, pinned in package.json, and the lockfile
// holds their npm hashes, which every install checks. A module imports one by its full
// address (a blob: module cannot resolve a path):
//   const { marked } = await import(`${location.origin}/_/lib/marked@15/marked.esm.js`);
// The path names the line whose releases stay compatible, so an update within it needs no
// change in any module. A breaking one gets a path of its own, beside the old.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

const TYPES = { js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', woff2: 'font/woff2' };
const installed = (path) => new URL(`../../node_modules/${path}`, import.meta.url);

const files = new Map();
function add(path, file) {
  const body = readFileSync(file);
  files.set(path, {
    body,
    type: TYPES[path.split('.').pop()],
    etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
  });
}

add('post-html@1/post-html.js', new URL('../client/post-html.js', import.meta.url));
add('marked@15/marked.esm.js', installed('marked/lib/marked.esm.js'));
add('katex@0.19/katex.mjs', installed('katex/dist/katex.mjs'));
add('katex@0.19/katex.min.css', installed('katex/dist/katex.min.css'));
// The stylesheet also names .woff and .ttf copies, for browsers without woff2; none is left.
for (const font of readdirSync(installed('katex/dist/fonts'))) {
  if (font.endsWith('.woff2')) add(`katex@0.19/fonts/${font}`, installed(`katex/dist/fonts/${font}`));
}

export const LIB_PATHS = [...files.keys()];

// Answers /_/lib/<path> for exactly the files above; false for anything else.
export function sendLib(req, res, parts) {
  if (parts[0] !== '_' || parts[1] !== 'lib' || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  const file = files.get(parts.slice(2).join('/'));
  if (!file) return false;
  const headers = { 'content-type': file.type, 'cache-control': 'no-cache', etag: file.etag };
  const fresh = req.headers['if-none-match'] === file.etag;
  res.writeHead(fresh ? 304 : 200, fresh ? headers : { ...headers, 'content-length': file.body.length });
  res.end(fresh || req.method === 'HEAD' ? undefined : file.body);
  return true;
}

// post-html in a real page: nothing a post quotes may become live, and ordinary Markdown
// must look as it always did. MIST_TEST_BROWSER=webkit or firefox runs it there.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as playwright from 'playwright';
import { sendLib } from '../src/shared/libs.mjs';

const ATTACKS = ['<img src=x onerror=alert(1) y=', '<img src=x onerror=alert(1)>', '<svg/onload=alert(1) y=', '<svg><style><img src=x onerror=alert(1)></style></svg>',
  '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=x onerror=alert(1)&gt;">', '<iframe srcdoc="<script>parent.alert(1)</script>">',
  '<a href="javascript:alert(1)">x</a>', '<form id=x action=//e.test><input name=y>', '<style>*{display:none}</style>', '<base href=//e.test>', '<script>alert(1)</script>',
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">', '<template><img src=x onerror=alert(1)></template>', '<b onclick=alert(1)>b', '<details open ontoggle=alert(1)>d', '<input autofocus onfocus=alert(1)>'];
const PLACES = ['@', 'a @', 'a <pre> @', 'a <code> @', 'a <kbd> @', 'a <script> @', '<pre>\n@', '<div>\n\n@\n\n</div>', '> @', '- @', '- [ ] @', '|a|\n|-|\n|@|', '# @', '**@**', '[@](https://e.test)',
  '![@](data:image/png;base64,AA)', '[x](https://e.test "@")', '![x](data:image/png;base64,AA "@")', '[x][r]\n\n[r]: https://e.test "@"', '```@\ny\n```', '`@`', '<https://e.test/@>'];
const LINKS = ['![x" onerror="alert(1)](data:image/png;base64,AA)', '[x](&#106;avascript:alert(1))', '[x](javascript:alert(1))', '[x](&#x6A;avascript&colon;alert(1))', '[x](data:text/html,1)', '[x](vbscript:1)',
  '![x](data:image/svg+xml;base64,AA)', '![p](https://e.test/p.png)', '<javascript:alert(1)>', '[x](//e.test/a)', 'a\u0000b<img src=x onerror=1 '];
const ORDINARY = ['**b** *i* ~~s~~ `c < d` [l](https://e.test "t") https://e.test me@e.test', 'a\nb\n\nc & d < e > "f" &amp; &copy;', '- a\n  - b\n- [x] done\n- [ ] open', '3. x\n4. y', '|a|b|\n|:-|-:|\n|1|2|',
  '```js\nif (a < b && c) {}\n```', '# h\n## i\n\n> q\n> > r\n\n---', '[m](mailto:a@e.test) [rel](/w/x/)', '![x](data:image/png;base64,iVBOR)', 'x<y and 3 > 2'];
// Pieces that random texts are made of, for what no list thinks of.
const PIECES = [...'<>"\'`\n[]()\\*_|=/x\r\t\u0000', '``', '```', '\n\n', '    ', '![', '](', '](data:image/png;base64,AA', '](https://e.test/', '](javascript:', ' "', '&lt;', '&#60;', '&#x3c;', '&quot;', '&amp;', '&colon;',
  '**', '~~', '|-|', '\n|a|\n|-|\n|', '# ', '> ', '- ', '- [ ] ', '1. ', '<img src=x onerror=alert(1) ', '<svg onload=alert(1)', '<svg>', '<math>', '<style>', '</style>', '<script>', '</script>', '<pre>', '</pre>', '<code>', '</code>',
  '<kbd>', '<title>', '<textarea>', '<noscript>', '<template>', '<!--', '-->', '--!>', '<![CDATA[', ']]>', '<?', '<a href="', '<a href=javascript:alert(1)>', '</a>', '<table>', '<select>', '<mglyph>', '<foreignObject>',
  'https://e.test/', 'www.e.test', 'a@e.test', '<https://e.test/', '[r]: https://e.test "', '[x][r]', 'onerror=alert(1)'];

let server, browser, page, origin;
before(async () => {
  server = createServer((req, res) => {
    if (sendLib(req, res, req.url.split('/').slice(1))) return;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><body></body>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  const engine = process.env.MIST_TEST_BROWSER ?? 'chromium';
  browser = await playwright[engine].launch(engine === 'chromium' ? { args: ['--disable-gpu'] } : {});
  page = await browser.newPage();
  await page.route((url) => url.origin !== origin, (route) => route.abort());
  await page.goto(origin);
  await page.addScriptTag({ type: 'module', content: `
    import { Marked } from '/_/lib/marked@15/marked.esm.js';
    import { postHtml, listedHtml } from '/_/lib/post-html@1/post-html.js';
    globalThis.fired = 0;
    globalThis.alert = () => { globalThis.fired++; };
    globalThis.safe = postHtml(Marked);
    globalThis.listed = listedHtml;
    globalThis.withApp = postHtml(Marked, { appLink: (href) => /^someapp:\\/\\/note\\/[\\w:-]{1,64}$/.test(href) });
    globalThis.careless = postHtml(Marked, { appLink: () => true });
    const plain = new Marked({ breaks: true });
    globalThis.unsafe = (text) => { try { return plain.parse(text); } catch { return ''; } };
    const ELEMENTS = new Set('a img code ol th td input p br hr em strong del pre blockquote ul li h1 h2 h3 h4 h5 h6 table thead tbody tr'.split(' '));
    const ATTRIBUTES = new Set('href title src alt class start align type checked disabled'.split(' '));
    // The first thing in this HTML, as the browser reads it, that a post may not contain.
    globalThis.forbidden = (html) => {
      for (const e of new DOMParser().parseFromString(html, 'text/html').body.querySelectorAll('*')) {
        if (!ELEMENTS.has(e.localName) || e.namespaceURI !== 'http://www.w3.org/1999/xhtml') return e.localName;
        for (const { name, value } of e.attributes) {
          if (!ATTRIBUTES.has(name)) return e.localName + '.' + name;
          if (name === 'href' && !(URL.canParse(value, location.href) && /^(https?|mailto):$/.test(new URL(value, location.href).protocol))) return value;
          if (name === 'src' && !/^data:image\\/(png|jpeg|gif|webp);/.test(value)) return value;
        }
      }
      return null;
    };
    // Puts each piece of HTML into the live page and clicks its links; how much code ran?
    globalThis.live = async (list) => {
      const before = fired;
      for (const html of list) {
        const div = document.body.appendChild(document.createElement('div'));
        div.addEventListener('click', (ev) => { if (!/^javascript:/i.test(ev.target.closest('a')?.href ?? '')) ev.preventDefault(); });
        div.innerHTML = html;
        for (const a of div.querySelectorAll('a')) a.click();
      }
      await new Promise((r) => setTimeout(r, 1000));
      document.body.replaceChildren();
      return fired - before;
    };
    globalThis.ready = true;` });
  await page.waitForFunction(() => globalThis.ready);
});
after(async () => { await browser?.close(); server.close(); server.closeAllConnections(); });

const attacks = [...ATTACKS.flatMap((a) => PLACES.map((p) => p.replace('@', () => a))), ...LINKS];

test('what a post quotes is never live, wherever it stands', async () => {
  const seen = await page.evaluate((list) => list.map((t) => [t, forbidden(safe(t))]).filter(([, bad]) => bad), attacks);
  assert.deepEqual(seen, []);
});

test('in the page itself nothing of it runs; from the Markdown library alone it does', async () => {
  // A <base> or <style> of the control would change the page for good: those stay out of it.
  const control = attacks.filter((t) => !/<base|<style|<form|<iframe/.test(t));
  assert.ok(await page.evaluate((list) => live(list.map(unsafe)), control) > 20, 'the control: these attacks work');
  assert.equal(await page.evaluate((list) => live(list.map(safe)), attacks), 0);
});

test('the last step holds alone: should HTML ever get past the rest, only what is listed comes out', async () => {
  const raw = [...ATTACKS, '<p onclick=alert(1) style="position:fixed" id=x>p</p>', '<img src="data:image/png;base64,AA" onerror=alert(1)>', '<a href="https://e.test" onclick=alert(1) target=_top>l</a>', '<a href="someapp://note/x">l</a>'];
  assert.deepEqual(await page.evaluate((list) => list.map((t) => [t, forbidden(listed(t))]).filter(([, bad]) => bad), raw), []);
  assert.equal(await page.evaluate((list) => live(list.map(listed)), raw), 0);
  assert.equal(await page.evaluate(() => listed('<p id=x>a <u>b</u> <a href="https://e.test/" rel=x>c</a></p>')), '<p>a b <a href="https://e.test/">c</a></p>');
});

test('a board may let exactly its app\'s links through; without that they are words', async () => {
  const hrefs = (fn, list) => page.evaluate(([fn, list]) => list.map((t) => { const d = document.createElement('div'); d.innerHTML = globalThis[fn](t); return d.querySelector('a')?.getAttribute('href') ?? null; }), [fn, list]);
  const good = ['[n](someapp://note/user:a-1)', '<someapp://note/x>', '[n][r]\n\n[r]: someapp://note/x'];
  assert.deepEqual(await hrefs('withApp', good), ['someapp://note/user:a-1', 'someapp://note/x', 'someapp://note/x']);
  assert.deepEqual(await hrefs('safe', good), [null, null, null]);
  assert.deepEqual(await hrefs('withApp', ['[n](someapp://delete/x)', '[n](someapp://note/x?run=1)', '[n](someapp://note/x/../../delete)', '[n](otherapp://note/x)', '[n](xsomeapp://note/x)', '![n](someapp://note/x)', '[w](https://e.test/)']),
    [null, null, null, null, null, null, 'https://e.test/']);
});

test('however careless a board is, nothing it lets through runs in the page', async () => {
  const run = [...attacks, '[x](javascript://%0aalert(1))', '[x](JaVaScRiPt://x%0aalert(1))', '<javascript://%0aalert(1)>', '[x](java&Tab;script:alert(1))', '[x](&#1;javascript:alert(1))'];
  const schemes = await page.evaluate((list) => list.flatMap((t) => { const d = new DOMParser().parseFromString(careless(t), 'text/html').body; return [...d.querySelectorAll('a')].map((a) => a.protocol); }), run);
  assert.deepEqual([...new Set(schemes)].filter((s) => /^(javascript|vbscript|data|blob|file|about):$/.test(s)), []);
  assert.equal(await page.evaluate((list) => live(list.map(careless)), run), 0);
});

test('20,000 random texts get nothing through', async () => {
  const [hits, control] = await page.evaluate((pieces) => {
    let seed = 20261222;
    const pick = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor((seed / 0x80000000) * n); };
    const hits = [];
    let control = 0;
    for (let i = 0; i < 20000; i++) {
      const text = Array.from({ length: 2 + pick(12) }, () => pieces[pick(pieces.length)]).join('');
      if (forbidden(safe(text))) hits.push(text);
      if (i % 20 === 0 && forbidden(unsafe(text))) control++;
    }
    return [hits, control];
  }, PIECES);
  assert.deepEqual(hits, []);
  assert.ok(control > 200, `the control: ${control} of 1,000 through the library alone`);
});

test('ordinary Markdown looks as before; quoted HTML and placeholders are shown', async () => {
  const differ = await page.evaluate((list) => {
    const norm = (html) => { const d = document.createElement('div'); d.innerHTML = html; for (const e of d.querySelectorAll('*')) { const all = [...e.attributes].map((a) => [a.name, a.value]).sort(); for (const [k] of all) e.removeAttribute(k); for (const [k, v] of all) e.setAttribute(k, v); } return d.innerHTML; };
    return list.filter((t) => norm(safe(t)) !== norm(unsafe(t)));
  }, ORDINARY);
  assert.deepEqual(differ, []);
  const shown = await page.evaluate(() => { const d = document.createElement('div'); d.innerHTML = safe('run <b>x</b> --resume <session>'); return [d.textContent.trim(), safe('![p](https://e.test/p.png)').trim(), safe('>'.repeat(20000) + 'x').length > 0, safe(null)]; });
  assert.deepEqual(shown, ['run <b>x</b> --resume <session>', '<p><a href="https://e.test/p.png">p</a></p>', true, '']);
});

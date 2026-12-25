// Markdown from anyone, as HTML that can go into the page. A post may quote a mail or a web
// page, and what it quotes must never run: code in the page has the page's full rights. HTML
// in the text is shown as text; and of whatever the Markdown library makes of it, only the
// elements and attributes below are copied out. (Checking what goes in is not enough: the
// library has spots of its own that pass text on unescaped.)
//   const lib = `${location.origin}/_/lib`;
//   const [{ Marked }, { postHtml }] = await Promise.all([
//     import(`${lib}/marked@15/marked.esm.js`), import(`${lib}/post-html@1/post-html.js`)]);
//   const md = postHtml(Marked);
//   element.innerHTML = md(text);
// Links go to web pages and mail addresses. A board that also wants links into an app of its
// person's names them, as narrowly as it can, since a post may quote a stranger's text:
//   const md = postHtml(Marked, { appLink: (href) => /^someapp:\/\/note\/[\w-]{1,64}$/.test(href) });
const ELEMENTS = {
  a: ['href', 'title'], img: ['src', 'alt', 'title'], code: ['class'], ol: ['start'], th: ['align'], td: ['align'], input: ['type', 'checked', 'disabled'],
  p: [], br: [], hr: [], em: [], strong: [], del: [], pre: [], blockquote: [], ul: [], li: [], h1: [], h2: [], h3: [], h4: [], h5: [], h6: [],
  table: [], thead: [], tbody: [], tr: [],
};
const opensAPage = (href) => { try { return /^(https?|mailto):$/.test(new URL(href, location.href).protocol); } catch { return false; } };
// Schemes that run or show something in the page itself: no board can let these through.
const inThePage = (href) => { try { return /^(javascript|vbscript|data|blob|file|filesystem|about|view-source):$/.test(new URL(href, location.href).protocol); } catch { return true; } };
const FINE = {
  href: opensAPage,
  src: (value) => /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=]*$/i.test(value),
  class: (value) => /^language-[\w+#.-]+$/.test(value),
  start: (value) => /^\d{1,9}$/.test(value),
  align: (value) => /^(left|center|right)$/.test(value),
  type: (value) => value === 'checkbox',
};
const plain = (text) => String(text ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** Copies `from`'s children into `to`, element by element; anything not listed leaves its text only. */
function copyListed(from, to, appLink) {
  for (const node of from.childNodes) {
    if (node.nodeType === 3) { to.append(node.data); continue; }
    if (node.nodeType !== 1) continue;
    const name = node.localName;
    const html = node.namespaceURI === 'http://www.w3.org/1999/xhtml';
    if (!html || !Object.hasOwn(ELEMENTS, name)) { to.append(node.textContent); continue; }
    const copy = to.ownerDocument.createElement(name);
    for (const attribute of ELEMENTS[name]) {
      const value = node.getAttribute(attribute);
      const fine = (FINE[attribute]?.(value) ?? true) || (name === 'a' && attribute === 'href' && !inThePage(value) && appLink(value) === true);
      if (value !== null && fine) copy.setAttribute(attribute, value);
    }
    if (name === 'img' && !copy.hasAttribute('src')) { to.append(node.getAttribute('alt') ?? ''); continue; }
    if (name === 'input' && !copy.hasAttribute('type')) continue;
    // A link that opens no page is its words.
    if (name === 'a' && !copy.hasAttribute('href')) { copyListed(node, to, appLink); continue; }
    if (name === 'input') copy.setAttribute('disabled', '');
    copyListed(node, copy, appLink);
    to.append(copy);
  }
}

/** The parser's document and the copy's are inert: nothing in them loads or runs. */
export function listedHtml(html, { appLink = () => false } = {}) {
  const to = document.implementation.createHTMLDocument('').createElement('div');
  copyListed(new DOMParser().parseFromString(html, 'text/html').body, to, appLink);
  return to.innerHTML;
}

export function postHtml(Marked, { appLink = () => false } = {}) {
  const markdown = new Marked({ breaks: true, renderer: {
    html: ({ text }) => plain(text),
    // Behind an inline <pre> or <code> the library passes text on as it is.
    text: (token) => (token.escaped && !token.tokens ? plain(token.text) : false),
    // Drawn, a picture from elsewhere would tell its server that the post was read: a link instead.
    image: ({ href, title, text }) => (FINE.src(href)
      ? `<img src="${plain(href)}" alt="${plain(text)}"${title ? ` title="${plain(title)}"` : ''}>`
      : opensAPage(href) ? `<a href="${plain(href)}">${plain(text || href)}</a>` : plain(text)),
  } });
  return (text) => {
    try { return listedHtml(markdown.parse(String(text ?? '')), { appLink }); } catch { return plain(text); }
  };
}

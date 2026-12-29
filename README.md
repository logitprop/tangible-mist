# tangible mist

A web UI that an agent keeps rewriting while it runs. The agent does not build an app
and leave: it stays attached, is woken by what happens in the UI, looks into it and
hot-swaps its code without a reload. The name riffs on utility fog: an interface that
reshapes itself into whatever is needed.

The agent lives outside, in whatever harness it runs in. All it needs is a way to be
woken by an inbound event and a shell to run `mist`.

One live UI is a **wisp**: its backbone, its tabs, its event log and the people invited
to it. A host runs any number of wisps.

- **[How it works](docs/how-it-works.md)**: the same, in pictures.
- **[agents.txt](docs/agents.txt)**: plain-text guide for the agent that drives it.
- **[Waking Claude Code or Codex](docs/harnesses.md)**: routes for the notify command, dated.

## Shape

```
 agent ──mist (HTTP)──▶ host ◀──WebSocket──▶ endpoint (browser tab) …
   ▲                     │  └─ backbone (worker thread)
   └──── notify command ◀┘     event log
```

- **Host**: the fixed framework: HTTP server, sockets, event log, capability links.
- **Backbone**: one per wisp, a worker thread running the agent's backbone modules. It
  receives messages from endpoints, sends messages and code to them, and decides what
  reaches the agent.
- **Endpoints**: browser tabs. Each starts empty, gets its own code, and can message
  the backbone. A phone and a laptop in the same wisp can run entirely different modules.
- **The wrapper** (host, `src/client/boot.js`, `src/host/backbone-runtime.mjs`) loads and
  swaps code, captures errors, sends heartbeats and runs the agent's eval. `mist push`
  cannot reach it; changing it means changing this repository and restarting.

The wrapper keeps no application state and owns none of the modules' DOM. Modules decide
what they keep and where (in memory, in the tab's storage, with the backbone, or
nowhere), where they draw, and what a swap does to it. The agent looks at anything in a
tab with `mist eval` while the tab is connected.

Unhandled errors go from the wrapper straight to the host's event log, never through
agent code, so a broken backbone can't hide its own failure. Nothing is rolled back
automatically: the agent gets the error and decides whether to fix forward or push an
older version (`mist code … --version n`).

## Quick start

```sh
pnpm install
node bin/mist.mjs serve &                          # http://127.0.0.1:5281
node bin/mist.mjs wisp demo --notify 'cat >> /tmp/demo-events.txt'
node bin/mist.mjs invite demo --name Alice          # single-use link; open it, click Join
node bin/mist.mjs ls demo                           # find the endpoint id
node bin/mist.mjs push demo <endpoint> hello hello.mjs
```

The agent token is created in the state directory (`./var` by default) on first start,
and `mist` reads it from there. Behind a TLS proxy, set `MIST_PUBLIC_URL` to the public
origin so invite links and cookies use it.

## Modules

A module is an ES module whose default export mounts it and may return a cleanup.
Pushing a module with an existing name swaps it: the old version's cleanup runs with
`'swap'`, and whatever it returns reaches the new version as `ctx.handoff`, in memory and
as is (a DOM node, a socket, an AudioContext). Removing a module runs its cleanup with
`'remove'`. A fresh mount (first push, reload, new tab) gets `undefined`, and
`ctx.module.previous` says which version a swap replaces, so the new one can migrate
what it was handed.

```js
// endpoint module: keeps its button, in place, across swaps
export default function mount(ctx) {
  const b = ctx.handoff?.b ?? document.body.appendChild(document.createElement('button'));
  let count = ctx.handoff?.count ?? 0;
  b.textContent = `clicked ${count}`;
  ctx.listen(b, 'click', () => { b.textContent = `clicked ${++count}`; ctx.send({ count }); });
  return (why) => (why === 'swap' ? { b, count } : b.remove());
}
```

Endpoint `ctx`: `handoff`, `send(data)` (to the backbone), `on(fn)` (from the backbone),
`listen(target, type, fn)`, `cleanup(fn)`, `module` (`name`, `version`, `previous`),
`endpoint` (`id`, `identity`, `caps`). Everything registered through `ctx` is released on
swap; the module's DOM stays until the module removes it. A mount that throws is
reported to the agent and noted in the corner of the page.

Data that should outlive a reload lives outside modules altogether.
`examples/endpoint-store.mjs` is one way: a reactive JSON store on `globalThis`, kept in
`localStorage` under the wisp's name, so it outlives the tab, and shared between open tabs
of the same wisp.

```js
// backbone module
export default function mount(ctx) {
  ctx.onJoin((e) => { if (e.isNew) ctx.push(e.id, 'hello', helloCode); });
  ctx.onMessage((data, from) => ctx.notify('clicked', { data, from: from.endpoint }));
}
```

Backbone `ctx`: `onMessage(fn(data, from))`, `onJoin`, `onLeave`,
`send(endpointId, data)`, `broadcast(data)`, `push(endpointId, name, code)`,
`code(name, version)`, `endpoints()`, `notify(title, data)` (wakes the agent),
`dir` (a directory for the wisp's own files), `handoff`, `module`, `cleanup`. Their
cleanup gets `'swap'` or `'remove'` too. With no `onMessage` handler
installed, endpoint messages go to the agent as they are.

Modules have full rights in their page or worker, deliberately. So does whatever they
import: the host serves a few libraries itself (at `/_/lib/…`, see `src/shared/libs.mjs`):
`marked` and `katex`, pinned by hash, and `post-html`, which makes Markdown safe to put into
a page. A module can also import from any URL (for example
`https://esm.sh/d3`), which trusts that server with the page.

## Events

Every wisp keeps an event log (`mist events <wisp>`). What goes right reaches the agent
through the backbone: `notify` from backbone code, and, when no backbone code handles them,
endpoint messages (`message`) and new tabs (`endpoint.new`). What goes wrong comes straight
from the host: `error`, `endpoint.unresponsive`, `backbone.unresponsive`,
`backbone.exited`, and messages or joins while the backbone is down. So does
`outside.code`, the first time a module loads a script from another site: that is allowed,
but the agent should know. Connects (marked `new` for a new tab), disconnects and code
pushes are logged without waking.

Waking events are batched: delivery waits for 1.5 s of quiet, or at most 8 s. Then the
wisp's notify command runs once per batch with `/bin/sh -c`, with the undelivered events
as a JSON array on stdin and `MIST_WISP`, `MIST_FIRST`, `MIST_LAST` set. It is retried with
backoff until it exits 0. Every event carries a `group` key: equal keys mean the same
kind of thing (the same error, one tab's messages from one module), so a command can
fold them.

How much of a batch reaches the agent, and when, is the command's business.
`examples/notify-budget.mjs` keeps it under a character budget (a bucket that refills per
second, with a flat fee per message for what the agent's harness adds), folds a batch
into one line per group when it would overspend, and pipes the result to any command
that wakes an agent.

A burst of identical errors is reported as the first occurrence plus one count once the
burst ends. A tab or backbone stuck in a loop can't report itself, so both send
heartbeats. When a visible tab goes quiet, the host pings it: browsers answer WebSocket
pings outside the page's code, so a tab that answers is stuck (`endpoint.unresponsive`),
and one that doesn't is suspended, asleep or offline (`endpoint.asleep`, no wake). Hidden
tabs get three minutes, since browsers slow their timers, and tabs the browser froze are
left alone.

## Access

- The agent API needs the agent token.
- People join through single-use invite links carrying an identity
  (`mist invite demo --identity '{"name":"Bo"}'`). Opening a link only shows a Join
  button; the click redeems it. Link previews fetch URLs and would otherwise burn it.
- A joined browser can run the wisp's code and send events, nothing else. Sockets from
  other origins are refused.
- Opening an invite link of a wisp this browser has already joined leads to the wisp.
- Only the wisp itself and pages on the host's loopback may show a wisp in a frame
  (`MIST_FRAME_ANCESTORS` changes that), so a wisp can live in an agent harness's viewer.
  Over HTTPS the cookie is `SameSite=None; Secure; Partitioned`: it works in such a
  frame, and the framed login is separate from the browser's own tabs.

## Installing a wisp as an app

Every wisp has its own web app manifest, scoped to the wisp's path, so each wisp installs as
a separate app with its own window, name and icon (Chrome and Edge install it; Safari adds
it to the Dock; Firefox needs an extension). The agent sets how it looks:

```sh
mist app piano --name "Piano practice" --color "#2a6fdb" --icon piano.svg
```

An installed app opens a new window, which is a new, empty endpoint: let the backbone set
it up in `onJoin`, and keep what must outlive a window with the backbone, not in the
browser.

## Push notifications

A wisp can notify people whose tabs are closed (on an iPhone, the wisp must be added to the
Home Screen and opened from there). A tab module offers the switch, and only a tap or click
may call it:

```js
ctx.listen(button, 'click', () => ctx.push.enable());   // asks permission, subscribes
await ctx.push.state();                                  // 'on' | 'off' | 'denied' | 'unsupported'
```

The backbone sends to a person (by invite name), an endpoint id, or `'*'`:

```js
const { sent, gone, failed } = await ctx.pushTo('Alice', { title: 'Bo', body: 'Are you coming?', url: '/w/demo/' });
```

The host signs with its own VAPID key (kept in the state directory) and encrypts each
message for the receiving browser (RFC 8291 and 8292, `node:crypto` only). Endpoints must
belong to a known push service (`MIST_PUSH_HOSTS`), so a joined browser can't aim the host
at addresses inside its network. Subscriptions the push service no longer knows are dropped;
other failures are reported as `push.failed`.

## A public host

On a host the open internet reaches, set `MIST_PROFILE=public` and `MIST_API_PORT`:

- the agent API listens only on `127.0.0.1:$MIST_API_PORT`; the browser port has no `/api`;
- a stranger gets the same answers whether a wisp exists or not, and the manifest and icon
  need the session;
- cookies are `SameSite=Lax` (and `Secure` over HTTPS), sessions end after 90 days unused
  (`MIST_SESSION_DAYS`), and `mist sessions` / `mist revoke` sign devices out;
- the wisp page gets a strict CSP (no third-party origins, no framing), and every response
  `nosniff`;
- sockets need the exact public origin, and each connection is capped
  (`MIST_RATE`, default 40 messages per second, bursts of 200; `MIST_MAX_MESSAGE`);
- failed invite redemptions are logged.

`MIST_RESTART_STAMP=<file>` makes the host exit when that file changes, so a deploy that
can't restart the service itself only touches the file.

## Examples

`examples/` holds the modules of a first session. Push the store before the modules
that use it:

```sh
mist push demo backbone relay examples/backbone-relay.mjs     # forwards chat, shares the wisp's layout
mist push demo backbone setup examples/backbone-setup.mjs     # fills every new tab at once, without the agent
mist push demo <endpoint> store examples/endpoint-store.mjs
mist push demo <endpoint> arch examples/endpoint-arch.mjs     # live diagram; the dots are real traffic
mist push demo <endpoint> anatomy examples/endpoint-anatomy.mjs   # what a swap does, step by step
mist push demo <endpoint> hello examples/endpoint-hello.mjs   # a chat with the agent, as a tree
```

## Status

An experiment, young and moving. The end-to-end tests run in headless Chromium; it has
also been used by hand in Firefox on macOS. Safari and phones are untested.

## Development

`pnpm test` runs the end-to-end suite in headless Chromium (Playwright). On a machine
without Playwright's browsers, install one first: `pnpm exec playwright install chromium`.

## Credits

Designed by [logitprop](https://github.com/logitprop). Written by Claude (Opus 5.5), an
Anthropic model, working as an agent: code, tests and docs. Much of the design was
settled in a chat inside the first wisp, while it was being rebuilt underneath the
conversation.

## License

Public domain, via [the Unlicense](LICENSE): do whatever you want with it.

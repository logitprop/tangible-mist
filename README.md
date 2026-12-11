# tangible mist

A web UI that an agent keeps rewriting while it runs. The agent does not build an app
and leave: it stays attached, is woken by what happens in the UI, looks into it and
hot-swaps its code without a reload. The name riffs on utility fog: an interface that
reshapes itself into whatever is needed.

The agent lives outside, in whatever harness it runs in. All it needs is a way to be
woken by an inbound event and a shell to run `mist`.

## Shape

```
 agent ──mist (HTTP)──▶ host ◀──WebSocket──▶ endpoint (browser tab) …
   ▲                     │  └─ backbone (worker thread)
   └──── notify command ◀┘     event log
```

- **Host**: the fixed framework: HTTP server, sockets, event log, capability links.
- **Backbone**: one per hub, a worker thread running the agent's backbone modules. It
  receives messages from endpoints, sends messages and code to them, and decides what
  reaches the agent.
- **Endpoints**: browser tabs. Each starts empty, gets its own code, and can message
  the backbone. A phone and a laptop in the same hub can run entirely different modules.
- **The wrapper** (host, `src/client/boot.js`, `src/host/backbone-runtime.mjs`) loads and
  swaps code, captures errors, sends heartbeats and runs the agent's eval. `mist push`
  cannot reach it; changing it means changing this repository and restarting.

The wrapper keeps no application state. Modules decide what they keep and where: in
memory, in the tab's storage, with the backbone, or nowhere. The agent looks at
anything in a tab with `mist eval` while the tab is connected.

Unhandled errors go from the wrapper straight to the host's event log, never through
agent code, so a broken backbone can't hide its own failure. Nothing is rolled back
automatically: the agent gets the error and decides whether to fix forward or push an
older version (`mist code … --version n`).

## Quick start

```sh
pnpm install
node bin/mist.mjs serve &                          # http://127.0.0.1:5281
node bin/mist.mjs hub demo --notify 'cat >> /tmp/demo-events.txt'
node bin/mist.mjs invite demo --name Alice          # single-use link; open it, click Join
node bin/mist.mjs ls demo                           # find the endpoint id
node bin/mist.mjs push demo <endpoint> hello hello.mjs
```

The agent token is created in the state directory (`./var` by default) on first start,
and `mist` reads it from there. Behind a TLS proxy, set `MIST_PUBLIC_URL` to the public
origin so invite links and cookies use it.

## Modules

A module is an ES module whose default export mounts it and may return a cleanup.
Pushing a module with an existing name swaps it: the old version is cleaned up, and the
new one mounts in a fresh root element in the same spot.

```js
// endpoint module
export default function mount(ctx) {
  let count = 0;
  const b = document.createElement('button');
  b.textContent = 'click me';
  ctx.listen(b, 'click', () => { b.textContent = `clicked ${++count}`; ctx.send({ count }); });
  ctx.root.append(b);                          // this module's own element
}
```

Endpoint `ctx`: `root`, `handoff`, `send(data)` (to the backbone), `on(fn)` (from the
backbone), `listen(target, type, fn)`, `cleanup(fn)`, `module` (`name`, `version`,
`previous`), `endpoint` (`id`, `identity`, `caps`). Everything registered through `ctx` is
released on swap.

A swap keeps everything outside the module: other modules, globals, storage, the socket.
What the old version holds itself passes to the new one only if it hands it over: the
cleanup that `mount` returned may return a value, and the next version gets it as
`ctx.handoff`, in memory and as is (a DOM node, a socket, an AudioContext).
`ctx.module.previous` says which version it replaces, so it can migrate what it was
handed. A fresh mount (first push, reload, new tab) gets `undefined`.

```js
export default function mount(ctx) {
  const el = ctx.handoff?.el ?? document.createElement('canvas');
  ctx.root.append(el);
  return () => ({ el });                       // the next version keeps drawing on it
}
```

Data that should outlive a reload lives outside modules altogether.
`examples/endpoint-store.mjs` is one way: a reactive JSON store on `globalThis`, kept in
`sessionStorage`.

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
`dir` (a directory for the hub's own files), `handoff`, `module`, `cleanup`. With no `onMessage` handler
installed, endpoint messages go to the agent as they are.

Modules have full rights in their page or worker, deliberately. They can import from
any URL (for example `https://esm.sh/d3`).

## Events

Every hub keeps an event log (`mist events <hub>`). Events that wake the agent:
`endpoint.new`, `error`, `message`, `notify`, `backbone.unresponsive`,
`endpoint.unresponsive`, `backbone.exited`. Connects, disconnects and code pushes are
logged without waking.

Waking events are batched: delivery waits for 1.5 s of quiet, or at most 8 s. Then the
hub's notify command runs once per batch with `/bin/sh -c`: a readable summary on stdin,
and `MIST_HUB`, `MIST_TITLE`, `MIST_FIRST`, `MIST_LAST` set. It is retried with backoff
until it exits 0. `adapters/` has one for a harness that accepts inbound events; any
command that hands stdin to an agent works.

A burst of identical errors is reported as the first occurrence plus one count once the
burst ends. A tab or backbone stuck in a loop can't report itself, so both send
heartbeats and the host reports the silence.

## Access

- The agent API needs the agent token.
- People join through single-use invite links carrying an identity
  (`mist invite demo --identity '{"name":"Bo"}'`). Opening a link only shows a Join
  button; the click redeems it. Link previews fetch URLs and would otherwise burn it.
- A joined browser can run the hub's code and send events, nothing else. Sockets from
  other origins are refused.

## Examples

`examples/` holds the modules of a first session. Push the store before the modules
that use it:

```sh
mist push demo backbone relay examples/backbone-relay.mjs     # forwards chat, shares the hub's layout
mist push demo <endpoint> store examples/endpoint-store.mjs
mist push demo <endpoint> arch examples/endpoint-arch.mjs     # live diagram; the dots are real traffic
mist push demo <endpoint> anatomy examples/endpoint-anatomy.mjs   # what a swap does, step by step
mist push demo <endpoint> hello examples/endpoint-hello.mjs   # a chat with the agent, as a tree
```

## Development

`pnpm test` runs the end-to-end suite in headless Chromium (Playwright).

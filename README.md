# model-driven-ui (working name)

A web UI that an agent keeps rewriting while it runs. The agent does not build an app
and leave: it stays attached, is woken by what happens in the UI, reads and writes the
UI's state, and hot-swaps its code without a reload.

The agent lives outside, in whatever harness it runs in. All it needs is a way to be
woken by an inbound event and a shell to run `mdui`.

## Shape

```
 agent ──mdui (HTTP)──▶ host ◀──WebSocket──▶ endpoint (browser tab) …
   ▲                     │  └─ backbone (worker thread)
   └──── notify command ◀┘     event log
```

- **Host**: the fixed framework: HTTP server, sockets, event log, capability links.
- **Backbone**: one per hub, a worker thread running the agent's backbone modules. It
  holds shared state, receives messages from endpoints, sends messages and code to
  them, and decides what reaches the agent.
- **Endpoints**: browser tabs. Each starts empty, gets its own code, has its own state,
  and can message the backbone. A phone and a laptop in the same hub can run entirely
  different modules.
- **The wrapper** (host, `src/client/boot.js`, `src/host/backbone-runtime.mjs`) loads
  code, captures errors and reports them. `mdui push` cannot reach it; changing it means
  changing this repository and restarting.

Unhandled errors go from the wrapper straight to the host's event log, never through
agent code, so a broken backbone can't hide its own failure. Nothing is rolled back
automatically: the agent gets the error and decides whether to fix forward, migrate state
or push an older version (`mdui code … --version n`).

## Quick start

```sh
pnpm install
node bin/mdui.mjs serve &                         # http://127.0.0.1:5281
node bin/mdui.mjs hub demo --notify 'cat >> /tmp/demo-events.txt'
node bin/mdui.mjs invite demo --name Alice         # single-use link; open it, click Join
node bin/mdui.mjs ls demo                          # find the endpoint id
node bin/mdui.mjs push demo <endpoint> hello hello.mjs
```

The agent token is created in the state directory (`./var` by default) on first start,
and `mdui` reads it from there. Behind a TLS proxy, set `MDUI_PUBLIC_URL` to the public
origin so invite links and cookies use it.

## Modules

A module is an ES module whose default export mounts it and may return a cleanup.
Pushing a module with an existing name swaps it: the old one is cleaned up, the new one
mounts in its place, and state is untouched.

```js
// endpoint module
export default function mount(ctx) {
  ctx.state.count ??= 0;                       // the endpoint's store: plain JSON, persisted
  const b = document.createElement('button');
  const render = () => { b.textContent = `clicked ${ctx.state.count}`; };
  ctx.listen(b, 'click', () => { ctx.state.count++; ctx.send({ clicked: ctx.state.count }); });
  ctx.watch(render);                           // runs after any state change
  render();
  ctx.root.append(b);                          // this module's own element
}
```

Endpoint `ctx`: `root`, `state`, `watch(fn)`, `send(data)` (to the backbone), `on(fn)`
(from the backbone), `listen(target, type, fn)`, `cleanup(fn)`, `module`, `endpoint`
(`id`, `identity`, `caps`). Everything registered through `ctx` is released on swap.
Keep state in `ctx.state`, not in module variables or the DOM: that is what survives a
swap, a reload and a new device.

```js
// backbone module
export default function mount(ctx) {
  ctx.onJoin((e) => { if (e.isNew) ctx.push(e.id, 'hello', helloCode); });
  ctx.onMessage((data, from) => ctx.notify('clicked', { data, from: from.endpoint }));
}
```

Backbone `ctx`: `state`, `watch`, `onMessage(fn(data, from))`, `onJoin`, `onLeave`,
`send(endpointId, data)`, `broadcast(data)`, `push(endpointId, name, code)`,
`code(name, version)`, `endpoints()`, `notify(title, data)` (wakes the agent),
`cleanup`. With no `onMessage` handler installed, endpoint messages go to the agent as
they are.

Modules have full rights in their page or worker, deliberately. They can import from
any URL (for example `https://esm.sh/d3`).

## Events

Every hub keeps an event log (`mdui events <hub>`). Events that wake the agent:
`endpoint.new`, `error`, `message`, `notify`, `backbone.unresponsive`,
`endpoint.unresponsive`, `backbone.exited`. Connects, disconnects and code pushes are
logged without waking.

Waking events are batched: delivery waits for 1.5 s of quiet, or at most 8 s. Then the
hub's notify command runs once per batch with `/bin/sh -c`: a readable summary on stdin,
and `MDUI_HUB`, `MDUI_TITLE`, `MDUI_FIRST`, `MDUI_LAST` set. It is retried with backoff
until it exits 0. `adapters/` has one for a harness that accepts inbound events; any
command that hands stdin to an agent works.

A burst of identical errors is reported as the first occurrence plus one count once the
burst ends. A tab or backbone stuck in a loop can't report itself, so both send
heartbeats and the host reports the silence.

## Access

- The agent API needs the agent token.
- People join through single-use invite links carrying an identity
  (`mdui invite demo --identity '{"name":"Bo"}'`). Opening a link only shows a Join
  button; the click redeems it. Link previews fetch URLs and would otherwise burn it.
- A joined browser can run the hub's code and send events, nothing else. Sockets from
  other origins are refused.

## Development

`pnpm test` runs the end-to-end suite in headless Chromium (Playwright).

## Examples

`examples/` holds the modules of a first session: a chat box (`endpoint-hello.mjs`), a
backbone that forwards its messages to the agent and shares the hub's layout
(`backbone-relay.mjs`), and a live diagram of the architecture whose dots are the real
traffic (`endpoint-arch.mjs`).

```sh
mdui push demo backbone relay examples/backbone-relay.mjs
mdui push demo <endpoint> arch examples/endpoint-arch.mjs
mdui push demo <endpoint> hello examples/endpoint-hello.mjs
```

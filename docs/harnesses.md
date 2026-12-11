# Waking Claude Code or Codex

> Checked on 11 December 2026 against Codex CLI 0.173 and Claude Code 2.1.335. Nobody
> here uses these routes day to day, so this page is not kept up to date: check it
> against your versions. Only the Codex app-server route below was actually run.

The host runs a wisp's notify command once per batch of events, with the events as a JSON
array on stdin. Any route that turns that into a turn of an agent works; put
`examples/notify-budget.mjs` in front of it to keep the text under a budget.

## Codex: join the running app-server (tested)

Codex's app-server can run as a local daemon (`codex app-server daemon start`). Its
control socket is `~/.codex/app-server-control/app-server-control.sock` (a link), and it
speaks JSON-RPC over **WebSocket**, one message per frame. (`codex app-server proxy` only
relays raw bytes, so a client still has to do the WebSocket handshake.) Any number of
clients can connect, and every client on a thread sees that thread's turns live.

So a notify command can join the thread a person has open and add the batch to it:

1. `initialize` with `{ clientInfo: { name, version }, capabilities: null }`, then the
   notification `initialized`.
2. `thread/resume` with `{ threadId }`. On a running thread this rejoins it.
3. `turn/start` with `{ threadId, input: [{ type: 'text', text, text_elements: [] }] }`.
   If a turn is already running, this steers it instead of starting a new one.

What was measured, with two clients on one daemon, one playing the app and one playing
the notify command:

- the second client rejoined the first one's thread and started a turn there; the first
  client received all of it live (`turn/started`, the message, the streamed reply,
  `turn/completed`);
- sent while a turn was running a 12-second command, `turn/start` returned that turn's
  id, the turn took the new instruction into account, and only one turn completed.

Limits found: an `ephemeral` thread cannot be rejoined (there is no rollout to resume),
and the protocol is marked experimental. Whether a given Codex app is connected to such
a daemon was not checked.

```js
import WebSocket from 'ws';
import { readlinkSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';

const sock = readlinkSync(`${homedir()}/.codex/app-server-control/app-server-control.sock`);
const ws = new WebSocket(`ws+unix://${sock}:/`);
let id = 0;
const call = (method, params) => new Promise((resolve, reject) => {
  const n = ++id;
  ws.on('message', function on(d) {
    const m = JSON.parse(String(d));
    if (m.id !== n) return;
    ws.off('message', on);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  });
  ws.send(JSON.stringify({ id: n, method, params }));
});

ws.on('open', async () => {
  const [threadId] = process.argv.slice(2);
  const text = readFileSync(0, 'utf8');          // the batch, e.g. from notify-budget
  await call('initialize', { clientInfo: { name: 'tangible-mist', version: '0' }, capabilities: null });
  ws.send(JSON.stringify({ method: 'initialized' }));
  await call('thread/resume', { threadId, excludeTurns: true });
  await call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] });
  ws.close();
});
```

## Other routes (not tested here)

- **Codex, headless:** `codex exec resume <session> -` reads the prompt from stdin, so it
  can be the notify command directly. Each batch is a separate process writing to the
  session; don't have the same session open elsewhere at the time.
- **Claude Code, headless:** `claude -p --resume <session>`, the same way.
- **Claude Code, live:** a channel (a small MCP server that pushes each batch into a
  running session). Channels are a research preview, and a custom one needs Claude Code's
  development-channels flag.
- **Anything that can run a blocking command:** `mist events <wisp> --since <id> --wait 300`
  returns as soon as there is something new.

# The edge: a public wisp whose backbone stays home

**Status: built and tested (`test/edge.test.mjs`); not yet deployed anywhere.**

A wisp normally lives in one host process: the browser sockets, the join flow, the
backbone, the event log and the agent API side by side. That's fine on a private network.
For a wisp that people reach from the open internet it puts the code that strangers can
talk to in the same process, on the same machine, as the code that can wake agents and
read their state.

The edge splits the host in two:

- **The edge** is everything a browser talks to: the join flow, sessions, the fixed
  framework files, and the browser sockets. One edge process serves exactly one wisp.
  It holds no credential for anything else.
- **The core** is the host as it is today, minus the browser side for that wisp: the
  backbone, the event log, the code store, the agent API and notify. It runs on the
  agent's machine and connects *out* to the edge. Nothing ever connects in to it.

```mermaid
flowchart LR
  subgraph net["the internet"]
    people["📱 members' browsers"]
  end
  proxy["TLS + HTTP<br/><small>a tunnel or a reverse proxy</small>"]
  subgraph edgebox["edge (one per wisp, isolated)"]
    edge["join flow · sessions<br/>framework files · sockets"]
  end
  subgraph home["the agent's machine"]
    core["core: backbone · event log<br/>code store · agent API"]
    agent["🤖 agent"]
  end
  people --> proxy --> edge
  core -- "outbound link<br/><small>both ends prove who they are</small>" --> edge
  core <--> agent
```

## What the edge does

1. **Serves the fixed files** (the tab wrapper, the error reporter, the service worker, the
   libraries under `/_/lib/`) from its own build. The core cannot change them over the link.
2. **Owns invites and sessions.** The core makes an invite token, keeps it, and sends the
   edge only its hash, the identity and the expiry. The join flow runs on the edge: opening
   the link shows a button, the click redeems it, and the edge sets a session cookie whose
   secret it never stores (only its hash). Revoking a session is a message from the core.
3. **Accepts browser sockets** only with a valid session cookie and the exact Origin of
   its public URL, and with a valid access-gate token when a gate is configured (below).
   Every connection is rate-limited and size-capped before anything is passed on, and
   join attempts are limited per client address.
4. **Relays.** Each socket gets a tab id. The edge tells the core `open` (with the
   session's hash, its identity and the tab's hello), passes frames both ways, and says
   `close` when the socket goes. Frames from tabs are passed on only if their type is
   one the wrapper sends. Pings for the hang check travel over the link.
5. **Holds the fort while the core is away.** With no link, a signed-in tab gets an
   `away` message whose text the operator sets (an environment variable), and what the
   tab sends goes into a bounded queue on the edge's disk. When the link comes back, the
   edge replays it in order: each tab's `open`, its queued frames, and a `close` for tabs
   that left meanwhile. A held message carries the time the edge took it in, which the
   backbone gets as `from.queuedAt`. A tab that loads while the core is away shows the away text and
   stays empty until the core is back.

The edge serves exactly the routes the public profile already has. Before the session
check it answers only: the join page (GET shows, POST redeems), the fixed framework files
and the service worker. Everything else is a 404 that does no further work.

## What the core does differently

For a wisp with an edge, the core opens the link and gives each `open` a socket-shaped
object (send, close, ping, and events for messages, pongs and closing) that speaks over
the link. The wisp code is unchanged: it can't tell that a tab is remote. Waking the
agent works as before, through the wisp's notify command on the agent's machine. The
core's own browser port no longer serves the wisp at all.

**Every new device is announced.** A stranger holding a leaked invite link would first
sign in, so each new session sends a push notification to the members named with
`mist notice`, whatever the backbone's code does. If no one is named, or the push fails,
the agent is woken instead.

## The link

The core dials the edge's link port, which is separate from the browser port. Best is a
private network between the two (a tailnet), so strangers can't reach the link port at
all. Where there is none, the link goes through the reverse proxy on a path of its own,
and the handshake below is all a stranger reaches. Both ends authenticate with Ed25519
keys, and neither holds anything the other could replay:

1. The core sends a random nonce.
2. The edge answers with its own nonce and a signature, by its own key, over both nonces,
   the wisp id and the direction. The core checks it against the edge's public key, which
   it pinned when the edge was set up. **If that fails, the core hangs up before sending
   anything else.**
3. The core signs both nonces, the wisp id and the other direction with its own key. The
   edge checks it against the core's public key, which is all it knows of the core.

The edge makes its key pair on first start, in its own data directory, and prints the
public half; the core does the same in its state directory. A captured edge therefore
learns nothing that lets it pose as the core to a rebuilt edge. The link's transport
supplies the encryption: a WireGuard network (a tailnet) or TLS. Through a proxy that ends
TLS, the signatures prove who the two ends are, and the proxy is trusted not to tamper
with the stream after the handshake. One link at a time; a newer authenticated link
replaces an older one.

## What crosses into the core, and how it is treated

Everything from the edge is untrusted data, whoever sent it:

- **Frames are JSON** of a fixed set of types; the core parses them and drops anything
  else. The core has its own per-link caps (frames per second, bytes per second, largest
  frame), so a captured edge can flood it only within those.
- **Message data goes to the backbone** as structured data. Backbone code on a public wisp
  must never turn member input into code: no eval, no `new Function`, no import, no shell
  command, no file path from a message.
- **Error reports go to the event log and wake the agent.** Their text is written by a
  member's tab, or by a captured edge, so the agent reads them as data: such events carry
  `untrusted: true`, and their one-line form says so. Lengths are capped at both ends.
- **Push subscriptions** keep the core's allowlist of push services; the push signing key
  stays in the core.
- **Uploads** are written by the backbone under its data directory with names it chooses,
  and never executed.

## If someone takes over an edge

They can: read and change all of that wisp's traffic; act toward the backbone as any member
of that wisp; serve their own code to that wisp's browsers; flood the core within its caps;
and put text in front of the agent through error reports.

They can't: open a connection to the core (it has no way in); learn a credential for the
core or anything else; reach another wisp (separate process, data and, as deployed, its
own container); read the agent token, the event log, the code store or the push signing
key; or push code to the core.

**Give each public wisp its own hostname.** Two wisps on one origin share the browser's
same-origin rules, so a captured edge's code could read the other wisp's pages with its
members' cookies.

## Access gate: two variants

- **With a gate in front** (for example Cloudflare Access with a one-time code by email):
  strangers reach only the gate's login page, never the edge. The edge still checks the
  gate's signed token on every request and socket (signature against the gate's published
  keys, audience, issuer, expiry), so a route around the gate gets nowhere. The edge has
  no way out to fetch those keys; its core fetches them and sends them over the link, and
  until they arrive the edge answers nothing. A session is bound to the gate identity it
  was redeemed with, so turning the gate off later signs those sessions out. It costs
  members a login now and then.
- **Tokens only:** the invite link and the session cookie are the whole check. What
  strangers reach is then the proxy's TLS and HTTP parsing plus the few routes above. It
  gives up the second factor (a forwarded invite link or a copied cookie is then enough)
  and hiding from scanners.

**On a machine that runs other services,** give the edge a container network that it
shares only with the reverse proxy, so a captured edge can't reach the neighbours.

## Running one

On the machine the internet reaches, one edge per wisp:

```sh
MIST_STATE=/data mist edge-key              # make the edge's key; prints its public half
MIST_EDGE_WISP=family MIST_STATE=/data \
MIST_PUBLIC_URL=https://family.example.org MIST_CORE_KEY=<the core's key> \
MIST_AWAY_MESSAGE='Back in the morning.' mist edge
```

On the agent's machine, where the wisp lives:

```sh
mist core-key                              # the core's public half, for MIST_CORE_KEY
mist link family ws://<edge host>:5287/link --key <the edge's key> --public-url https://family.example.org
mist notice family Sam                     # who hears of every new device
mist invite family --name Sam              # the link now points at the edge
```

| Variable | Default | |
|---|---|---|
| `MIST_EDGE_WISP` | (required) | the one wisp this edge serves |
| `MIST_PUBLIC_URL` | (required) | the address browsers use; sockets must come from exactly this origin |
| `MIST_CORE_KEY` | none: every link refused | the core's public key |
| `MIST_STATE` | `var-edge/` | keys, sessions, invites, the away queue |
| `MIST_PORT`, `MIST_BIND` | 5285, 127.0.0.1 | for browsers, behind a proxy or tunnel |
| `MIST_LINK_PORT`, `MIST_LINK_BIND` | 5287, 127.0.0.1 | for the core only |
| `MIST_AWAY_MESSAGE` | a neutral line | shown on signed-in tabs while the core is away |
| `MIST_CLIENT_IP_HEADER` | none | the proxy's header naming the client, for the join limit |
| `MIST_JOIN_RATE` | `0.1,5` | joins per second per address, and the burst |
| `MIST_RATE` | `40,200` | messages per second per tab, and the burst |
| `MIST_QUEUE_BYTES` | 16 MB | how much the away queue may hold |
| `MIST_FRAME_ANCESTORS` | none: no frames | who may frame the pages of a session made from a `--framed` invite |
| `MIST_GATE_ISSUER`, `MIST_GATE_AUD`, `MIST_GATE_HEADER` | off | turn the gate check on; the core then needs `mist link ... --gate-keys <the gate's key URL>` |

## A session in someone else's frame

An agent harness may show a wisp in a pane of its own page, a frame of another site. A
plain session can't live there: its cookie is SameSite=Lax, which a cross-site frame
never gets, and every page says `frame-ancestors 'none'`. So framing is per invite:
`mist invite <wisp> --name <n> --framed`. Only that invite's join page, and the pages of
the session it makes, may be framed, and only by the origins in `MIST_FRAME_ANCESTORS`
(unset: by nobody). Its cookie is `SameSite=None; Secure; Partitioned`: the browser ties
it to the frame's top-level site, so it works under that site and nowhere else. The new
session is announced as "in a viewer pane". Give framed invites only to the person whose
viewer it is.

## Not in the first version

- Caching the tab code on the edge, so a tab that loads while the core is away still gets
  its page. A captured edge can serve code anyway, so this adds no new risk; it is just
  more to build.
- One network per edge where several edges share a machine.

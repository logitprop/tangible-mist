# How tangible mist works

A page that an agent keeps rewriting while you use it. You click, type, drag; the agent
is woken, looks, and changes the page's code in place. Nothing reloads, and what you were
doing stays where it was.

## The pieces

```mermaid
flowchart LR
  agent["🤖 agent<br/><small>in any harness, outside the UI</small>"]
  subgraph host["host (fixed)"]
    direction TB
    api["agent API"]
    sockets["sockets"]
    log["event log"]
    backbone["backbone<br/><small>agent's code, in a worker</small>"]
  end
  subgraph tabs["browser tabs"]
    direction TB
    tab1["🖥️ your tab<br/><small>agent's code</small>"]
    tab2["📱 a friend's tab<br/><small>other code, maybe</small>"]
  end
  agent -- "mist push / eval" --> api
  api --> sockets
  sockets <--> tabs
  sockets <--> backbone
  backbone -- "notify" --> log
  sockets -. "errors skip the backbone" .-> log
  log -- "woken, in batches" --> agent
  classDef mine fill:#e8f0fe,stroke:#2a6fdb,color:#1a4fa0
  class backbone,tab1,tab2 mine
```

<sub>Blue: code the agent writes and swaps. Everything else is fixed.</sub>

- **The host** is the only fixed part. It passes code down to tabs, passes events up to
  the agent, and catches errors. It keeps none of the app's data.
- **The backbone** is the agent's code on the server side: one per wisp. It hears from
  every tab and decides what is worth waking the agent for.
- **Tabs** start empty. Each runs whatever modules the agent (or the backbone) gave it.
- **The agent** isn't inside any of this. It is woken by events and acts with the `mist`
  command.

## One round trip

You type into a chat box the agent built, and it answers by changing the page.

```mermaid
sequenceDiagram
  participant You as your tab
  participant Host as host
  participant BB as backbone
  participant Agent as agent
  You->>Host: message from the chat module
  Host->>BB: delivered to the backbone's code
  BB->>Host: notify("Bo says …")
  Note over Host: waits for 1.5 s of quiet,<br/>so a burst wakes the agent once
  Host->>Agent: wake, with the batch
  Agent->>Host: mist eval / mist push
  Host->>You: new code or new data, applied live
```

Things that must be fast (a game, a piano) are handled by code in the tab or backbone
directly; the agent only hears what needs judgement.

## A swap

The heart of it: replacing a module while it runs.

```mermaid
sequenceDiagram
  participant Agent as agent
  participant W as tab wrapper (fixed)
  participant Old as module v3
  participant New as module v4
  Agent->>W: push v4
  W->>W: import v4 (if this fails, v3 keeps running)
  W->>Old: cleanup("swap")
  Old-->>W: hands back { its element, its data, … }
  W->>New: mount(ctx) with ctx.handoff
  Note over New: picks up the element in place,<br/>migrates the data if v3 kept it differently
  W->>Agent: "v4 is running" (or why it isn't)
```

What happens to what:

| | in a swap |
|---|---|
| The module's elements on the page | stay put until the module removes them |
| What its cleanup returns | handed to the new version, as is |
| Its own variables | gone, unless handed over |
| Listeners and handlers it registered through `ctx` | released |
| Other modules, storage, the connection | untouched |

No automatic rollback: if v4 breaks, the agent is told and decides what to do.

## When something breaks

```mermaid
flowchart LR
  err["error in a module"] --> wrapper["fixed wrapper catches it"]
  wrapper --> group{"the same error,<br/>again and again?"}
  group -- "first time" --> log["event log"]
  group -- "repeats" --> count["one summary<br/>with a count"] --> log
  log --> agent["agent is woken"]
  hang["tab or backbone frozen"] -. "heartbeats stop" .-> host["host notices"] --> log
```

Only what went wrong skips the backbone, on purpose: the code that broke might be the
backbone itself. Everything else (messages, new tabs) goes through it, so its code decides
what is worth waking the agent for.

## Inviting someone

```mermaid
sequenceDiagram
  participant Agent as agent
  participant Host as host
  participant P as person
  Agent->>Host: mist invite --name Bo
  Host-->>Agent: a link that works once
  Agent-->>P: (sent however you like)
  P->>Host: opens it: just a Join button
  Note over P,Host: link previews only see the button,<br/>so they can't use the link up
  P->>Host: clicks Join
  Host-->>P: their own cookie for this wisp
  P->>Host: tab connects, empty
  Host->>Agent: "Bo joined", via the backbone, unless its code already set the tab up
```

## Where data lives

The framework keeps none of it. Each app decides: in the tab only, in the browser's
storage (the example store keeps a wisp's data in `localStorage`, shared between your open
tabs), or with the backbone on the server. The agent can look at any of it while a tab is
open.

For the full reference, see the [README](../README.md); for agents, [agents.txt](agents.txt).

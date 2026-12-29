# The stand-in: a wisp while its backbone is away

**Status: a proposal. Nothing of this is built.**

A wisp lives where its backbone runs, often a laptop. When that is off, a page that is open
gets no answers, and one that is opened stays empty. A **stand-in** is a module the agent
writes, like the others, that runs on the person's device and answers in the backbone's
place. What it remembers, what it answers and what it keeps for later is the wisp's
business. The framework only lets it stand where it can do that.

```mermaid
flowchart LR
  subgraph device["a person's device"]
    board["board modules"]
    standin["stand-in<br/><small>the agent's code, its own store</small>"]
    fixed["tab wrapper<br/><small>fixed</small>"]
  end
  host["host or edge"]
  backbone["backbone"]
  board <-- "messages · code" --> standin
  standin <-- "messages · code" --> host
  host <--> backbone
  host -. "its own replacement, sign-out, errors, eval: around it" .- fixed
```

## It always stands in between

Not only while the backbone is away. So it learns by watching (what a chat shows today is
what it can show tomorrow), and it knows what has not been confirmed yet.

Two things pass through it, in both directions: **messages** (what board modules send, what
the backbone sends) and the board's **code** (the modules the host wants this tab to run).

```js
export default function mount(ctx) {
  ctx.onOut((data, from) => { /* a board module sends this to the backbone */ });
  ctx.onIn((data, to) => { /* the backbone sends this to the board */ });
  ctx.onCode((modules) => { /* the host wants the tab to run these */ });

  ctx.toBackbone(data);         // send something on, now or later
  ctx.toBoard(data, to);        // answer
  ctx.run(modules);             // have the tab run this code
  ctx.here;                     // is the backbone there? ctx.onHere(fn) for changes
  ctx.lastContact;              // when it last was
  ctx.store;                    // get, set (with an expiry), delete, keys: kept on the device
}
```

**A handler that returns `false` has dealt with it; anything else lets it pass, unchanged.**
So an empty stand-in changes nothing, and each wisp decides for itself: always open from
the device's copy, only while offline, or never.

- If a handler throws, rejects, or takes longer than 5 seconds, what it was handling passes
  by it, and the error is reported as any other.
- Order is kept: each direction is handled one after the other.

## What goes around it

- **Its own replacement and removal.** The host sends them to the tab wrapper, which swaps
  it like any module (with a handoff). A broken stand-in can always be replaced.
- **Error reports, the agent's eval, heartbeats, reload.**
- **The sign-out signal**, which wipes the device's copy.

## What is fixed

1. **The tab wrapper keeps one thing: the latest stand-in's code**, and starts it before it
   connects. Without that nothing could start offline. Everything else that lies on the
   device is there because the stand-in put it into its store.
2. **The service worker opens the page without a network.** It fetches the page and the
   fixed files from the network, always, and uses its copy only if the network does not
   answer within 3 seconds. An answer from the server, also a refusal, is never replaced by
   the copy. No agent code runs in the service worker: a broken one can lock a person out
   of a page, and nothing could be pushed to repair it.
3. **It says that it is a copy.** While the backbone is not there, the wrapper's corner shows
   that, with the time of the last contact. A board may say it better, not instead.

Only wisps that have a stand-in keep anything on a device. For all others nothing changes.

## What lies on the device, and for how long

- The page, the fixed files, the stand-in's code, and its store. **Not encrypted by us:** a
  key in the same place would protect nothing. The device's own encryption does, so a
  screen lock is a condition for anything private.
- **Entries expire.** `ctx.store.set(key, value, { days })`; the wrapper deletes what is over
  before the stand-in starts.
- **No contact, no copy.** If the device has not reached the server for `keepDays` (set with
  the stand-in, 30 by default), the wrapper wipes everything at the next opening, before
  anything is shown.
- **`ctx.forget()`** wipes it at once, for a button "delete from this phone".

## When a device is signed out

Everything above is deleted, unsent messages included, as soon as the device learns of it:

- a tab that is open: the server closes its socket with "signed out" (as today);
- a page that is opened: the server refuses it, and the service worker wipes on that answer;
- a tab whose socket is refused: the browser does not tell a page why, so the wrapper asks
  (`GET /w/<wisp>/signed-in`: yes or no) before it believes in a mere lack of network.

A stolen device that stays offline keeps its copy until `keepDays` are over, and only if
someone opens the page then.

## If someone takes over an edge

What a captured edge can do today: run its own code in members' pages while they are open,
and read what passes. New with a stand-in: it could read the copy on devices that open the
page, and **leave code behind** that starts offline. Against the second:

- **The core names the code.** With every contact it says which stand-in this is (version
  and SHA-256). The wrapper runs no other from then on and deletes what differs. `onCode`
  brings the same for the board's modules, and `ctx.run` runs only code the core has named.
- **A clean start for all devices.** The service worker's file carries a number the edge is
  started with (`MIST_EPOCH`). Browsers check that file past the service worker itself. A
  new number makes every device wipe page, code and store at its next contact.

Between the clean-up and that next contact a device may open what the captured edge left.
And while an edge is captured, it can lie about all of this, as it can about everything.

## Sharing from other apps

Android offers an installed web app in its share sheet if the app's manifest says so, and
then sends the file as a form to the wisp's address, before any page is open. So two small
pieces are fixed; what a wisp makes of a file is its own business:

- **The manifest entry**, per wisp and off by default: `mist app <wisp> --share
  application/pdf,image/*`.
- **The service worker takes the form**: POST only, at most 20 MB in all, kept on the device
  for a day. It then opens the wisp, and modules get it: `ctx.onShare((share) => …)` with
  title, text and files, again after a reload until `share.done()`.

The file does not leave the device by this. Any website can send a form to that address, so
a wisp must treat it as a draft and ask before sending. Without the service worker the
request reaches the edge, which answers 404 and reads no body, as today.

## Not in this version

- Sending while the page is closed (background sync).
- Several stand-ins in one wisp.
- Telling a closed device by push that it has been signed out.

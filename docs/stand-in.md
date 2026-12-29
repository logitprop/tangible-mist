# The stand-in: a wisp while its backbone is away

`examples/offline-chat/` is a small chat that uses all of this.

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
  ctx.onOut((data, from) => { /* a board module (from.module) sends this to the backbone */ });
  ctx.onIn((data, to) => { /* the backbone sends this to the board */ });
  ctx.onCode((modules) => { /* all the modules the host wants the tab to run */ });

  ctx.toBackbone(data);         // send something on: kept on the device until the backbone has it
  ctx.waiting();                // what it does not have yet; ctx.onTaken(fn(id)) as it gets it
  ctx.toBoard(data, to);        // answer
  ctx.run(modules);             // have the tab run exactly this code
  ctx.here;                     // 'yes', 'away' (an edge is there, its host not) or 'no'; ctx.onHere(fn)
  ctx.lastContact;              // when the backbone last was there
  ctx.store;                    // get, set (with an expiry), delete, keys: kept on the device
  ctx.forget();                 // delete all of it now
}
```

It is installed with `mist push <wisp> stand-in <module> [file] [--days 30]`, one per wisp, for
every device at once. A page that is open gets it at once, and `onCode` runs for what the page
runs already. Set the handlers before the first `await` in `mount`: what comes in between
passes by.

**A handler that returns `false` has dealt with it; anything else lets it pass, unchanged.**
So an empty stand-in changes nothing, and each wisp decides for itself: always open from
the device's copy, only while offline, or never.

- If a handler throws, rejects, or takes longer than 5 seconds, what it was handling passes
  by it, and the error is reported as any other.
- Order is kept: each direction is handled one after the other.
- A message a handler lets pass is as fleeting as without a stand-in: sent if there is a
  connection, else kept by this page only. What must arrive goes through `ctx.toBackbone`: it is
  written down on the device first, sent again after every reconnect and every reopening, and
  deleted once the backbone has taken it. It carries an id (`from.id` in the backbone) that the
  host remembers, so that it counts once.
- **A tab that opens from the copy goes on with it until the backbone has set it up**, and then
  runs exactly what the backbone gave it. For the backbone it is a new tab like any other: it
  has no modules yet, and `onJoin` pushes what it always pushes. When its handlers are through,
  the host tells the tab, and only then what was not pushed is taken down. The same code is not
  mounted twice, and new code takes the old one's place with a handoff, so the page is never
  empty in between. What runs from the copy is not reported to anyone as current: a page that
  was repaired, or a module that was taken away, would live on just on the devices that use the
  copy.
- **While the backbone is broken or not running** nobody has set the tab up, and the copy goes
  on, over reconnects, too. What the agent pushes by hand meanwhile is taken in after 2 s.

## What goes around it

- **Its own replacement and removal.** The host sends them to the tab wrapper, which swaps
  it like any module (with a handoff). A broken stand-in can always be replaced, also one that
  hangs the page as soon as it starts: after three starts that never came to their end, one
  opening does without it, and the host can send a repaired one.
- **Error reports, the agent's eval, heartbeats, reload.**
- **The sign-out signal**, which wipes the device's copy.

## What is fixed

1. **The tab wrapper keeps one thing: the latest stand-in's code**, and starts it before it
   connects. Without that nothing could start offline. Beside it lie which sign-in the copy
   belongs to, when the server was last there, and what waits for the backbone. Everything else
   that lies on the device is there because the stand-in put it into its store.
2. **The service worker opens the page without a network.** It fetches the page and the fixed
   files from the network, always, and uses its copy only if the network does not answer within
   3 seconds, or a proxy says the server is not there (502 to 504; the files that follow the
   page do not wait for this again). Any other answer from the server is never replaced by the
   copy. The copy keeps the page's original headers, so its content security policy holds
   offline, too. No agent code runs in the service worker: a broken one can lock a person out
   of a page, and nothing could be pushed to repair it.
3. **It says that it is a copy.** While the backbone is not there, the wrapper's corner shows
   that, with the time of the last contact. A board may say it better, not instead.

Only wisps that have a stand-in keep anything on a device. For all others nothing changes.
A session made to live in a frame (`--framed`) keeps nothing either.

## What lies on the device, and for how long

- The page, the fixed files, the stand-in's code, and its store. **Not encrypted by us:** a
  key in the same place would protect nothing. The device's own encryption does, so a
  screen lock is a condition for anything private.
- **Entries expire.** `ctx.store.set(key, value, { days })`, at most and by default the days
  the stand-in was installed with; the wrapper deletes what is over before the stand-in starts.
- **No contact, no copy.** If the device has not reached the server for that long (30 days by
  default), the wrapper wipes everything at the next opening, before
  anything is shown. The server answering counts as contact, also while the backbone is away.
- **The copy belongs to one sign-in.** A new session on the device, another person or
  another invite, starts empty, and is told if something of the earlier one was never sent.
- **`ctx.forget()`** wipes it at once, for a button "delete from this phone", also what still
  waits to be sent: ask first if `ctx.waiting()` is not empty.
- **Browsers delete, too.** Safari removes what a site keeps after seven days of use without a
  visit to it, unless it was added to the Home Screen.
- **On a host that serves several wisps from one origin** (a private network's), each
  wisp's code can read every other's copy, as it can read their pages today. Private things
  belong behind an edge of their own, which has its own origin.

## When a device is signed out

Everything is deleted as soon as the device learns of it: databases, caches, local and
session storage, the push subscription, the service worker. Never the cookies: a parent
domain's would go, too. The device learns of it from

- a tab that is open: the server closes its socket with "signed out" (as today);
- a page that is opened: the server's refusal;
- a tab whose socket is refused: the browser does not tell a page why, so the wrapper asks
  (`GET /w/<wisp>/signed-in`, same origin only, never cached) before it believes in a mere
  lack of network.

**Only on a clear word.** The server says it with a header of its own (`x-mist:
signed-out`). No 403, 410 or 5xx without it wipes anything, or a deploy, a proxy or an
emergency switch in between would empty people's devices. When a person opens the page of an
edge, signed out, the browser itself is also told to delete the site's storage
(`Clear-Site-Data`): for a device that has no service worker to do it, with or without a
stand-in. Only when it is opened: a foreign site that embeds the address gets the refusal
without that, or it could empty the device of someone who is signed in.

**Unsent messages are not dropped in silence.** What waits in `ctx.toBackbone` is the
person's words. When the device is signed out, the page says how many were not sent, without
their text.

A stolen device that stays offline keeps its copy until its days are over, and it is deleted
then only if someone opens the page.

## If someone takes over an edge

What a captured edge can do today: run its own code in members' pages while they are open,
and read what passes. New with a stand-in: it could read the copy on devices that open the
page, and **leave code behind** that starts offline. Against the second:

- **The core names the code.** With every contact it sends the stand-in there is, and the
  wrapper replaces whatever else lies on the device. For the board's modules it keeps the
  SHA-256 of each one the core last sent, and `ctx.run` runs nothing else.
- **A foreign service worker is replaced.** A captured edge can register one under a name of
  its own, and a 404 for that name does not remove it: it would stay for good. Browsers ask
  for a worker's file past the worker itself and mark the request (`Service-Worker:
  script`). So the edge answers every such request, whatever the path, with the fixed
  worker; and that worker, finding itself under any other address than its own, deletes
  caches and stores, unregisters, and loads the open pages again. (The answer needs
  `Service-Worker-Allowed: /`: a browser refuses a new version whose path does not cover the
  scope, and the foreign one would stay.) Only the person's unsent words are left. Measured in
  Chromium, Firefox and WebKit: gone one to three seconds after the first opening.
- **A clean start for all devices.** The worker's file and the page carry a number the edge is
  started with (`MIST_EPOCH`, letters and digits). With a new one every device deletes page,
  code and store at its next contact, before the stand-in would start. Only the messages that
  wait stay: they are the person's words, data and not code, and go out as usual.
- **Not covered: words put into someone's mouth.** Among what waits there may also be messages
  that whoever held the edge left on the device, and they go out in the person's name. They
  could do that while they held it, too. After a real capture, go through what arrived from
  that time with the people it came from.

**What remains:** code left behind runs until the first contact with the clean edge. A worker
can be registered so that the browser asks for its file at most once a day. So what a captured
edge left can still run for up to a day after the first contact with the clean one. And while
an edge is captured, it can lie about all of this, as it can about everything. After a real
capture, move the wisp to a new address and invite everyone anew.

## Sharing from other apps

Android offers an installed web app in its share sheet if the app's manifest says so, and
then sends the file as a form to the wisp's address, before any page is open. So two small
pieces are fixed; what a wisp makes of a file is its own business:

- **The manifest entry**, per wisp and off by default: `mist app <wisp> --share
  application/pdf,image/*`. It is there only while the wisp has a stand-in, because without
  one nothing may lie on a device. Chrome looks for a changed manifest about once a day.
- **The service worker takes the form**: only a POST, only as a page the person goes to (not in
  a frame), only at that one path, at most 20 files and 20 MB in all. It is kept on the device
  for a day, at most five at a time (the oldest goes, or any website could fill the device).
  It then opens the wisp, and every module that asks gets it: `ctx.onShare((share) => …)` with
  `title`, `text`, `url` and `files`, again after a reload until `share.done()`. If it was too
  large, the page says so.

The file does not leave the device by this. Any website can send a form to that address, so
a wisp must treat it as a draft and ask before sending. The kinds of files in the manifest
are a wish, not a check: what a file is, the backbone finds out from its bytes. Without the
service worker the request reaches the edge, which answers 404 and reads no body.

## Not in this version


- Sending while the page is closed (background sync).
- Several stand-ins in one wisp.
- Telling a closed device by push that it has been signed out.

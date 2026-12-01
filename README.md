<p align="center">
  <img src="docs/media/icon.svg" width="96" alt="Know CAP icon: a live green node, an amber arrow, and an amber service block">
</p>

<h1 align="center">Know CAP</h1>

<p align="center"><em>Systems design that actually runs.</em></p>

<p align="center">
  <img alt="Node.js 22.13 or later" src="https://img.shields.io/badge/Node.js-22.13%2B-1c1c1a?logo=nodedotjs&logoColor=6fcf9b&labelColor=1c1c1a&color=2e2e2a">
  <img alt="Zero npm dependencies" src="https://img.shields.io/badge/dependencies-zero-1c1c1a?labelColor=1c1c1a&color=2e2e2a">
  <img alt="Real SQLite through node:sqlite" src="https://img.shields.io/badge/SQLite-real-1c1c1a?logo=sqlite&logoColor=e6b17e&labelColor=1c1c1a&color=2e2e2a">
  <img alt="67 tests" src="https://img.shields.io/badge/tests-67-1c1c1a?labelColor=1c1c1a&color=2e2e2a">
</p>

<p align="center">
  <img src="docs/media/demo.gif" width="760" alt="A request is sent across a job-queue design: a packet travels the arrows, the trace lists each hop with its SQL, and rows appear in the SQLite table">
</p>

Know CAP is a systems design whiteboard where every box is a real running
component. Draw a client, an API, a queue, a database and a worker, wire them up,
and press Send: a real HTTP request travels your arrows and lands as a row in a real
SQLite table. Then crash the worker and find out what your diagram was hiding.

It comes with twelve core distributed-systems patterns. Each one opens on a naive
design that handles the happy path and falls over under chaos or load, and each is
graded by running it.

## Quick start

You need Node.js 22.13 or later (tested on Node 24; uses built-in `node:sqlite`).
There is nothing to install.

```sh
git clone https://github.com/manthedan/know-cap.git
cd know-cap
npm start          # then open http://127.0.0.1:4242
```

`PORT` and `HOST` change where it listens. `npm test` runs all 67 tests.

## What you can do

| | |
| --- | --- |
| ![A burst of six requests in flight, with the jobs table filling in beside the canvas](docs/media/canvas.jpg) | **Draw a system and send it traffic.** Nine kinds of component: client, gateway, REST API, SQLite, cache, queue, object store, worker and AuthZ. Send one request or a burst and watch the packets travel the arrows you drew. |
| ![The trace of one request: five hops, each with its timing and the SQL it ran](docs/media/trace.jpg) | **Read what really happened.** The trace lists every hop with its latency and the SQL it ran. Click a SQLite node to edit its `CREATE TABLE` statements, apply them live and browse the rows. |
| ![One of four challenges passed; the canvas replays the worker crashing mid-job](docs/media/challenges.jpg) | **Get graded by running it.** Each pattern has three or four challenges, marked happy path, chaos or scale. A failure is replayed on the canvas at the node where it happened, with a hint ladder if you want one. |
| ![The API node crashed and a request answered with HTTP 503](docs/media/chaos.jpg) | **Crash anything.** Any node can be crashed, slowed by 400 ms, partitioned from the network or frozen like a long garbage-collection pause. |
| ![Four of four challenges passed, three stars, Pattern Mastered and a promotion](docs/media/fixed.jpg) | **Fix it by hand.** Add a worker, wire it in, switch on heartbeats, a lease, fair scheduling and a dead-letter queue. The challenges run against whatever you built. |
| ![PulseChat two-phone live mini-app sending real messages through the canvas into SQLite](docs/media/live-app.jpg) | **Use it through a live mini-app.** Open the **App** tab (`Alt+4`) or pop out `/live-app.html` to drive your architecture from a real web app — two-phone chat, search engine, split-editor pastebin, CI log terminal, ticket checkout, AuthZ workspace, or an auto-generated CRUD admin for Sandbox. |
| ![The Pattern Map of twelve core patterns of system design](docs/media/levels.jpg) | **Work through twelve core patterns.** Stars, XP and a rank that starts at Whiteboard Rookie, all kept in your browser. |

## The twelve core patterns

Between them, these twelve playable designs cover the core building blocks of
production distributed systems:

| Code | Pattern | What has to hold |
| --- | --- | --- |
| `P01` | Job Scheduler & Batch Queue | Leases and heartbeats, retries into a dead-letter queue, fair queues across tenants |
| `P02` | Distributed Rate Limiter | Atomic token buckets, and a stated choice between failing open and failing closed |
| `P03` | Search Over a Large Corpus | Inverted-index shards, hedged requests against a slow shard, near-real-time indexing |
| `P04` | Chat & Streaming Delivery | One order per conversation, deduplicated retries, catch-up after a reconnect |
| `P05` | Versioned Pastebin & Large-Text Store | Small documents inline, large ones content-addressed, conflicting saves refused |
| `P06` | Async Runner & Resumable Live Streamer | A stream that resumes from the last event, and a cancel that reaches the worker |
| `P07` | Distributed Cache & Affinity Router | Consistent hashing, one refill per expired key, a shield for hot keys |
| `P08` | High-Contention Reservations & Locks | Holds that expire, duplicate-safe confirms, fencing tokens against a paused holder |
| `P09` | Usage Metering & Exact Billing Pipeline | Every event counted exactly once, and late events after an invoice is sealed |
| `P10` | Multi-Tenant AuthZ & Instant Revocation | Relationship tuples, revocation with no stale cache, fail closed |
| `P11` | Durable Workflows & Side-Effect Safety | A step history that survives a crash after the side effect, and saga compensation |
| `P12` | Replicated KV Store & Leader Failover | Majority-quorum writes, terms that fence off an old leader, no stale reads |

Every pattern has a naive starting design, a reference design (**Reference** in the
top bar; loading it earns no stars) and its challenges. There is also a **Freebuild
Sandbox** (`FREE`) with no problem attached.

Master a pattern with three stars and its core building block unlocks in the
**Backpack**: six pre-wired stamps you can drop onto another canvas. In the sandbox
all six are unlocked.

## From a terminal

The design on the canvas answers at `/sandbox`, so `curl` goes through the same
nodes:

```sh
curl -X POST http://127.0.0.1:4242/sandbox/v1/jobs \
  -H 'Content-Type: application/json' \
  -d '{"tenant_id":"team_alpha","type":"resize-images"}'
```

```json
{"job_id":"job_a70500","status":"DONE","job":{"id":"job_a70500","tenant_id":"team_alpha","type":"resize-images",
 "status":"DONE","attempts":1,"lease_owner":"w1", ...},"_traceId":"tr_a14b22ae","_hops":5,"_latencyMs":23}
```

That is the reference design for `P01` answering: five hops, 23 ms, and the job
already run by worker `w1`.

The open tab hears about it on a server-sent event stream (`GET /api/workspace/events`)
and animates the packet and refreshes the SQLite tables as it happens.

Every browser tab has its own workspace on the server (`X-Workspace-Id`, kept in
`sessionStorage`), so two tabs on two patterns never touch. A bare `curl` goes to
the tab you used last; add `-H 'X-Workspace-Id: <id>'` to pin one. The server keeps
at most 20 workspaces and prunes the idle ones.

## Closed-book mode

![A blank canvas with the 15-minute drill timer and the pattern's API and schema contract](docs/media/closed-book.jpg)

**Blank** in the top bar starts the current pattern on an empty whiteboard, the way
it would start in an interview:

- a 15:00 drill timer sits in the Mission header;
- an **API & schema contract** card lists the endpoints and exact SQLite tables,
  derived from the starting design and sample requests, never from the reference;
- components dropped from the rail arrive preconfigured for the pattern: a SQLite
  node with its schema and seed rows, a worker with its role (`search_shard` in
  `P03`, `log_runner` in `P06`).

<kbd>⌘Z</kbd> undoes it.

## The whiteboard

![The same design in the light theme](docs/media/light.jpg)

| Key | Tool |
| --- | --- |
| <kbd>1</kbd> / <kbd>V</kbd> | Select. <kbd>Shift</kbd>+click adds to the selection, dragging empty canvas draws a marquee, <kbd>⌘A</kbd> selects all |
| <kbd>H</kbd>, <kbd>Space</kbd>+drag, middle-drag, two-finger scroll | Pan. Pinch or <kbd>⌘</kbd>+scroll zooms |
| <kbd>A</kbd> / <kbd>5</kbd> | Arrow. Or drag from a port dot |
| <kbd>F</kbd> / <kbd>R</kbd> | Zone frame, a labelled boundary behind nodes |
| <kbd>T</kbd> / <kbd>8</kbd>, double-click empty canvas | Text note |
| <kbd>P</kbd> / <kbd>7</kbd> | Freehand pen |
| <kbd>Alt</kbd>+drag | Clone. <kbd>⌘D</kbd> duplicates, <kbd>⌫</kbd> deletes, arrow keys nudge |
| <kbd>⇧1</kbd> / <kbd>⌘0</kbd> | Zoom to fit / reset to 100% |
| <kbd>Alt</kbd>+<kbd>1</kbd>–<kbd>4</kbd>, <kbd>[</kbd> <kbd>]</kbd> | Mission / Inspect / Trace / App |
| <kbd>M</kbd> | Open the Pattern Map |

Frames, notes and ink are whiteboard-only annotations: they are saved and undoable
but never sent to the runtime. **Sketch** switches the canvas to hand-drawn strokes,
and there is a light theme. **Export** writes a real `.excalidraw` scene or a 2× PNG.

## How it works

```mermaid
flowchart LR
  canvas([Canvas<br/>nodes and wires]) -- "POST /api/workspace/sync" --> ws[Workspace<br/>one per tab]
  app([Live Mini-App &amp; Terminal<br/>/sandbox/...]) --> ws
  ws --> rt[Runtime<br/>walks each request along the wires]
  rt --> nodes[Components<br/>SQLite, cache, queue, store, workers, AuthZ]
  rt -- "trace and state, over SSE" --> canvas
  ws -- "POST /api/workspace/evaluate" --> ev[Evaluator<br/>scripted challenge runs]
  ev --> rt
```

- **The diagram is the configuration.** The canvas is a graph of nodes and wires.
  `server/engine/runtime.js` builds a runtime from it and walks each request across
  the wires, so a missing arrow is a missing route.
- **SQLite is SQLite.** Each database node is its own in-memory database from Node's
  built-in `node:sqlite` (`server/engine/sqlite-node.js`). Statements that would touch
  files (`ATTACH`, `DETACH`, `VACUUM`) are refused.
- **The other components are small working copies** (`server/engine/components.js`):
  a toy Redis with expiry, atomic token-bucket scripts, streams and locks; a queue
  with leases, heartbeats, fair scheduling and a dead-letter queue; an object store
  addressed by SHA-256; workers that can serve as inverted-index search shards. The
  AuthZ node keeps its relationship tuples in SQLite.
- **A challenge is a scripted run** (`server/engine/evaluator.js`): send these
  requests, crash this node mid-job, then check what the database says. It runs in
  isolation against your graph.
- **The front end** (`public/`) is hand-written ES modules and SVG — including the
  embedded and pop-out live mini-apps (`public/live-app.js`). No framework, no
  bundler, no build step.

## Repository

| Path | What is in it |
| --- | --- |
| `server/index.js` | The HTTP server: static files, the workspace API, the `/sandbox` proxy and the event stream |
| `server/engine/` | The runtime, the components, the tracer and the challenge evaluator |
| `server/levels/` | The twelve core patterns and the sandbox: starting design, reference design, challenges |
| `public/` | The whiteboard studio: canvas, inspector, trace, live mini-apps, closed-book mode, export |
| `tests/` | 67 tests covering the engine, every pattern's reference design, the server, live mini-apps and front-end logic |
| `docs/media/` | README screenshots, demo GIF, icon and social card |

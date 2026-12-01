<img src="assets/icon.svg" width="64" height="64" alt="">

# Know CAP

*Systems design that actually runs.*

**Gamified live systems design playground** with an Excalidraw-style interactive whiteboard where every box on the canvas is backed by a **real running toy component** (real HTTP routing, real `node:sqlite` databases with editable DDL schemas & live table browsers, Redis Lua/Streams caches, fair-tenant queues + DLQs, SHA-256 content-addressed blob stores, inverted-index search shards, and Zanzibar-lite AuthZ tuple graphs).

## Quick Start

Requires Node.js >= 22.13 (tested on Node 24; uses built-in `node:sqlite` — zero npm install required).

```bash
npm start
# -> Open http://127.0.0.1:4242
```

Run the full test suite (all 12 Basis Vectors + SQLite schema flow + HTTP server & live `/sandbox` proxy):

```bash
npm test
```

## What You Can Do

1. **Draw & Wire Live Systems**: Drag components on the dot-grid canvas (toggle **✎ Sketch** for Excalidraw hand-drawn strokes), wire arrows between `Client`, `Gateway`, `REST API`, `SQLite DB`, `Redis Cache`, `Queue`, `Object Store`, `Worker`, and `AuthZ DB`.
2. **Edit Real SQLite Schemas & Watch Data Flow**: Click any SQLite node to edit its `CREATE TABLE ...` DDL, apply it live to `node:sqlite`, fire `POST`/`GET`/`PUT` requests (or `curl http://127.0.0.1:4242/sandbox/v1/...`), watch animated packets travel along your wired arrows, and see live rows & SQL statements update in real time.
3. **Inject Chaos Faults**: Crash nodes (`💀`), inject latency spikes (`🐌 +400ms`), freeze lock holders (`⏸ GC Pause`), or trigger network partitions (`🔀`) right from the inspector.
4. **Master All 12 Orthogonal Basis Vectors**: Every core distributed-systems pattern is a playable level (`B01` through `B12`, plus `FREE` Sandbox) with a Naive Baseline (passes happy path, visibly fails chaos), Reference Solution, live challenge suite, actionable fix hints, stars (`★★★`), and XP tracking:
   - `B01` · Job Scheduler & Batch Queue
   - `B02` · Distributed Rate Limiter
   - `B03` · Search Over a Large Corpus
   - `B04` · Chat & Streaming Delivery
   - `B05` · Versioned Pastebin & Large-Text Store
   - `B06` · Async Runner & Resumable Live Streamer
   - `B07` · Distributed Cache & Affinity Router
   - `B08` · High-Contention Reservations & Locks
   - `B09` · Usage Metering & Exact Billing Pipeline
   - `B10` · Multi-Tenant AuthZ & Instant Revocation
   - `B11` · Durable Workflows & Side-Effect Safety
   - `B12` · Replicated KV Store & Leader Failover
5. **Live Sample Mini-Apps (`App` tab / `/live-app.html`)**: Open the **App** drawer tab (`Alt+4`) or click **Pop out ↗** to interact with a real web app backed directly by your live `/sandbox/v1/*` server and `node:sqlite` (two-phone chat, search engine, split-editor pastebin, CI log terminal, ticket checkout, authz workspace, feature flag console, and an auto-generated CRUD admin app for Sandbox).

## Whiteboard ergonomics (Excalidraw parity)

| Key | Tool |
| --- | --- |
| `1` / `V` | Select — `Shift`+click multi-select, drag empty canvas for a marquee, `⌘A` select all |
| `H`, `Space`+drag, middle-drag, two-finger scroll | Hand / pan (pinch or `⌘`+scroll zooms) |
| `A` / `5` (`C`) | Arrow / wire — or drag from a port dot |
| `F` / `R` | Zone frame (labelled boundary behind nodes) |
| `T` / `8`, double-click empty canvas | Text note |
| `P` / `7` | Freehand pen |
| `Alt`+drag | Clone-drag · `⌘D` duplicate · `⌫` delete · arrows nudge |
| `⇧1` / `⌘0` | Zoom to fit / reset to 100% |
| `Alt+1/2/3`, `[` `]` | Mission / Inspect / Trace |

Frames, notes and ink are whiteboard-only annotations: they are saved and undoable but never sent to the runtime.
**Export ▾** in the canvas pill writes a real `.excalidraw` scene (`exportToExcalidraw(graph, annotations)` in `public/export.js`) or a 2× PNG.

## Closed-Book Mode (blank-canvas drill)

**Blank** (topbar, beside Reset / Reference, undoable with `⌘Z`) starts the active Basis Vector on an empty whiteboard:

- a compact **15:00 drill timer** (play / pause / reset) sits in the Mission header;
- a collapsible **API & Schema Contract** card lists the level's endpoints and exact SQLite tables / columns (derived from the naive starter schema and the sample requests — never from the reference);
- components dropped from the rail are **level-aware**: a SQLite / AuthZ DB arrives with the level's schema + seed rows, a Worker with the level's role (`search_shard` in B03, `log_runner` in B06), a REST API with the level's service role and a Gateway with the naive baseline edge settings. A SQLite node on any other schema shows a one-click **Load level schema & seed** in its inspector.

## Per-tab workspaces

Every browser tab owns an isolated runtime (`X-Workspace-Id`, kept in `sessionStorage`; `?workspaceId=` on the SSE stream), so two tabs on two levels never clobber each other. The server keeps at most 20 workspaces and prunes the idle ones. A bare terminal `curl …/sandbox/…` goes to the most recently active tab; add `-H 'X-Workspace-Id: <id>'` to pin one. Every end-to-end request header (`x-*`, `idempotency-key`, `last-event-id`, `authorization`, …) is forwarded into the simulated request, and a malformed JSON body gets `400 { "ok": false, "error": "Invalid JSON body" }`.

## Live terminal sync

`GET /api/workspace/events` is a Server-Sent Events stream. Every request that enters through `/sandbox/*` is broadcast as a `traffic` event carrying `{ trace, state }`, so running the copied `curl` in a terminal animates the packet on the open canvas and refreshes the SQLite tables in real time.


<p align="center">
  <img src="assets/icon.svg" width="80" height="80" alt="Know CAP: On-Call icon">
</p>

<h1 align="center">Know CAP · On-Call</h1>

<p align="center"><em>Systems design that actually runs — and then pages you at 3 AM.</em></p>

**An on-call survival game for distributed systems.** You inherit a naive architecture that is live and
serving real traffic. Chaos is scheduled. Ship the right pattern, on the right component, before it lands.

Nothing is faked. Every component on the board is a real toy runtime (real HTTP routing, real
`node:sqlite` databases, Redis-style caches and streams, leased queues with DLQs, a content-addressed
blob store, Zanzibar-style tuple graphs). Every **incident** is a scripted attack replayed against a fresh
clone of *your current architecture* on that engine. Every **patch card** is a real mutation of the graph.
If the engine says the job got stuck, it got stuck.

```bash
npm start            # Node >= 22.13 (built-in node:sqlite) — zero npm install
# -> http://127.0.0.1:4242
npm test             # engine + game + the whiteboard studio
```

## A shift

| | |
| --- | --- |
| **Radar** | The timeline at the top. Unknown blips resolve into named incidents as they approach; the pager panel says what each one is about to do. |
| **Board** | The live architecture. Cyan packets are real requests, hop by hop. Click any component to open it up: live SQLite rows, last SQL, queue leases, cache keys. |
| **Patches** | Your hand. Drag a card onto the component where that pattern *lives* (or press `1`–`9`, then click). A wrong component bounces the card and tells you why. Rollouts take a few seconds. |
| **⚡ Deploy points** | Earned by healthy traffic. An outage chokes your income exactly when you need it. |
| **Error budget** | Your health bar. A breach takes a chunk, then keeps burning until the fix is live. Zero = paged out. |
| **Runbook** | Stuck on an open incident? Open the runbook: it names the fix, for a price. |
| **Chaos storm** | The finale. Every incident strikes again, back to back. Whatever you really fixed, holds. |

Some incidents need two patches working together (a lease is useless without a second worker to take the
job; a fencing token is useless unless storage enforces it). A fleet patch shows its rollout ring and badge
on every component it reconfigures — both gateways, the queue and its workers.

And not every card in your hand is a good idea. The eight **bad deploys** fix nothing and really backfire on
the live system, so you can feel why each one is an anti-pattern:

| Bad deploy | What it actually does to production |
| --- | --- |
| **Raise the Timeout** | +280 ms on the component — packets crawl, slow requests earn fewer points |
| **One Big Lock** | +180 ms of lock contention, and the cross-process race is untouched |
| **Add More Logging** | +120 ms of log I/O, and `DEBUG` spam buries your feed |
| **Blind Retries ×10** | every request is re-sent: real duplicate rows / 409s / double charges until the service is idempotent |
| **Restart Everything** | the component flaps at deploy and again every 22 s |
| **Bigger Box** | −15% deploy-point income and a recurring cloud bill |
| **Sticky Sessions** | extra traffic piled on one hot node, +150 ms |
| **Nightly Cleanup Cron** | a pointless `03:00 CRON` latency spike every 13 s |

None of them touch the error budget on their own, and all of them are recoverable: **roll back** a bad deploy
by clicking its ↩ badge on the component, the *Roll Back* button in the pager, or pressing `R`.

Rank is **S** for a shift with zero breaches, down to **F** for getting paged out. The post-mortem explains
every incident — what went wrong and exactly which patterns hold it.

`Space` pause (you can still read and deploy) · `1`–`9` arm a patch · `R` roll back · `,` `.` speed · `M` mute · `Esc` cancel

## The rotation — all 12 Core Patterns

| Week | Services |
| --- | --- |
| **1 · Shadowing** | `P01` Job Scheduler · `P02` Rate Limiter · `P04` Chat Delivery · `P05` Versioned Pastebin |
| **2 · Primary** | `P03` Corpus Search · `P06` Live Log Streamer · `P07` Distributed Cache · `P09` Metering & Billing |
| **3 · Staff rotation** | `P08` Contention & Reservations · `P10` Multi-Tenant AuthZ · `P11` Durable Workflows · `P12` Replicated KV |

34 incidents, 42 patterns, 8 bad ideas. Three difficulties: **Shadow** (long warnings, drop targets light
up, free runbooks), **Primary**, and **Staff** (terse pages, fast chaos).

**Chaos Week** is the roguelike mode: five random shifts on one carried-over error budget, with a perk
draft (*Canary Pipeline*, *Blameless Culture*, *Chaos Monkey Contract*…) after every shift you survive.

**The Runbook** is the collection: every pattern you have shipped, with the reason it works.

## How it is built

```
server/engine/        the live toy runtime (unchanged soul): routing, node:sqlite, caches, queues, tracer
server/levels/        the 12 core pattern architectures (naive + reference)
server/game/
  content.js          patch cards, incidents, decoys, perks, ambient traffic for every service
  incidents.js        runs an incident against a fresh clone of the player's graph (never throws)
  session.js          the shift: seeded schedule, economy, rollouts, breaches, mitigation, scoring
  api.js              /api/game/*  — the client owns the clock, the server owns every outcome
public/index.html     the game shell          public/game/board.js   wires, packets, shockwaves
public/game/shift.js  one shift (HUD, radar, pager, hand, drag & drop, inspector)
public/game/audio.js  fully procedural WebAudio (traffic plays a pentatonic scale; outages detune it)
public/game/main.js   rotation map, briefings, post-mortems, Chaos Week, runbook
public/studio.html    the original Excalidraw-style whiteboard studio (freebuild sandbox)
```

The shift clock is client-driven (`POST /api/game/step` advances one half-second tick) and fully seeded,
so a shift can be paused, run at 3×, or replayed deterministically in a test. `tests/game.test.js` proves the
design with the real engine: the naive architecture breaches every incident; every listed counter defends
and is minimal; decoys defend nothing, every one of them measurably hurts, and production is clean again after
a rollback; every component a card reconfigures gets its badge; an idle engineer is paged out on all 12 services; an engineer who
reads the radar can run a flawless **S** on every service at every difficulty; a purely reactive one survives,
bruised.

```bash
# drive a shift from a terminal
SID=$(curl -s -XPOST localhost:4242/api/game/start -d '{"levelId":"07-job-scheduler","difficulty":"senior","seed":7}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).state.sid')
curl -s -XPOST localhost:4242/api/game/play -d "{\"sid\":\"$SID\",\"cardId\":\"dlq\",\"nodeId\":\"q\"}"
curl -s -XPOST localhost:4242/api/game/step -d "{\"sid\":\"$SID\",\"steps\":4}"
```

## Studio (freebuild whiteboard)

The original live whiteboard is still here at **`/studio.html`**: drag components, wire arrows, edit real
SQLite DDL, fire requests, inject faults, export `.excalidraw`. Its API (`/api/workspace/*`, `/sandbox/*`,
per-tab workspaces, SSE terminal sync) is unchanged.

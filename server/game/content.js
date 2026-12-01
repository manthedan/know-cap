/**
 * KNOW CAP · ON-CALL — game content.
 *
 * Every service on the rotation is one of the 12 core pattern levels. The game never fakes an
 * outcome: an INCIDENT is a scripted attack run against a fresh clone of the player's current
 * architecture on the real engine (real routing, real node:sqlite), and a PATCH card is a real
 * mutation of that architecture graph. `tests/game.test.js` proves every counter listed here.
 */

/* ------------------------------------------------------------------ helpers */
const set = (nodeId, key, value) => (g) => {
  const n = g.nodes.find((x) => x.id === nodeId);
  if (n) n.config[key] = value;
};
const relabel = (nodeId, label) => (g) => {
  const n = g.nodes.find((x) => x.id === nodeId);
  if (n) n.label = label;
};
/** Adds a node (and every wire that touches it) exactly as the reference architecture has it. */
const addFromReference = (nodeId, overrides = null) => (g, level) => {
  if (g.nodes.some((n) => n.id === nodeId)) return;
  const ref = level.solutionGraph.nodes.find((n) => n.id === nodeId);
  if (!ref) return;
  const node = JSON.parse(JSON.stringify(ref));
  if (overrides) Object.assign(node.config, overrides);
  g.nodes.push(node);
  const ids = new Set(g.nodes.map((n) => n.id));
  for (const e of level.solutionGraph.edges) {
    if ((e.from === nodeId || e.to === nodeId) && ids.has(e.from) && ids.has(e.to) && !g.edges.some((x) => x.from === e.from && x.to === e.to)) {
      g.edges.push({ ...e, id: `g_${e.from}_${e.to}` });
    }
  }
};
const all = (...fns) => (g, level) => fns.forEach((f) => f(g, level));

/** family: flow (cyan) · safety (violet) · resilience (green) · capacity (amber) */
const card = (id, name, mono, family, cost, targets, blurb, teach, wrongTip, apply, extra = {}) => ({
  id, name, mono, family, cost, targets, blurb, teach, wrongTip, apply, kind: "pattern", deploy: 6, ...extra,
});

/* ------------------------------------------------------------------ decoys */
export const DECOYS = {
  bigger_box: {
    lure: ["worker", "database", "service"],
    effect: { drag: 0.85, bill: 30, tag: "$$$ XL" },
    side: "Cloud bill: −15% deploy-point income while {node} runs on 4× the hardware. Reliability: unchanged.",
    id: "bigger_box", name: "Bigger Box", mono: "XL", family: "capacity", cost: 5, kind: "decoy", deploy: 8,
    blurb: "Vertically scale the instance. 4× the cores, 4× the RAM.",
    roast: "You bought a bigger box. The bug moved in and is enjoying the extra RAM.",
  },
  blind_retries: {
    lure: ["client", "service"],
    effect: { retries: true, tag: "RETRY ×10" },
    side: "Every request is now sent twice. Without idempotency that is a duplicate write; a failure fails three more times.",
    id: "blind_retries", name: "Blind Retries ×10", mono: "RTY", family: "resilience", cost: 4, kind: "decoy", deploy: 4,
    blurb: "Wrap every call in a retry loop. No keys, no backoff.",
    roast: "Retries without idempotency: now it fails ten times — or succeeds twice.",
  },
  restart_all: {
    lure: ["service", "worker"],
    effect: { flap: { every: 44, down: 5 }, tag: "RESTART LOOP" },
    side: "{node} drops out for a rolling restart right now — and again every 22 seconds.",
    id: "restart_all", name: "Restart Everything", mono: "RST", family: "resilience", cost: 3, kind: "decoy", deploy: 10,
    blurb: "Rolling restart of the fleet. It worked last time.",
    roast: "Off and on again. The state came back exactly as broken as you left it.",
  },
  more_logging: {
    lure: ["service", "gateway"],
    effect: { latency: 120, spam: true, tag: "DEBUG" },
    side: "+120 ms of log I/O on {node}, and DEBUG spam burying your feed.",
    id: "more_logging", name: "Add More Logging", mono: "LOG", family: "flow", cost: 3, kind: "decoy", deploy: 4,
    blurb: "DEBUG level everywhere. Ship it.",
    roast: "You can now watch the outage in 4K. It is still an outage.",
  },
  raise_timeout: {
    lure: ["gateway", "service"],
    effect: { latency: 280, tag: "30s" },
    side: "+280 ms on every call through {node}. Slow requests earn fewer deploy points.",
    id: "raise_timeout", name: "Raise the Timeout", mono: "30s", family: "capacity", cost: 3, kind: "decoy", deploy: 4,
    blurb: "Bump every timeout to 30 seconds so nothing 'fails'.",
    roast: "Same failure, now thirty seconds slower and holding a connection the whole time.",
  },
  cron_cleanup: {
    lure: ["database"],
    effect: { cron: { every: 26, down: 5, latency: 600 }, tag: "CRON" },
    side: "Every 13 seconds a pointless full-table job stalls {node} for +600 ms.",
    id: "cron_cleanup", name: "Nightly Cleanup Cron", mono: "CRON", family: "safety", cost: 4, kind: "decoy", deploy: 6,
    blurb: "A script that reconciles the damage every night at 03:00.",
    roast: "A nightly script will fix it. It is 3 AM. It IS night. Nothing was fixed.",
  },
  sticky_sessions: {
    lure: ["gateway", "client"],
    effect: { latency: 150, extra: 1, tag: "HOT" },
    side: "Traffic piles onto {node}: an extra request every tick and +150 ms from the hotspot.",
    id: "sticky_sessions", name: "Sticky Sessions", mono: "PIN", family: "flow", cost: 4, kind: "decoy", deploy: 6,
    blurb: "Pin every client to one box so state 'just works'.",
    roast: "Every client is now pinned to a box. Then the box died, and took them with it.",
  },
  global_mutex: {
    lure: ["service", "gateway"],
    effect: { latency: 180, tag: "LOCK" },
    side: "+180 ms of lock contention on {node}. The race is between two processes; it never noticed.",
    id: "global_mutex", name: "One Big Lock", mono: "MTX", family: "safety", cost: 5, kind: "decoy", deploy: 6,
    blurb: "A single in-process mutex around the hot path.",
    roast: "The lock lives in one process. The race lives across two. They never met.",
  },
};
const decoy = (id) => ({ ...DECOYS[id], targets: "*", apply: (g) => g, teach: DECOYS[id].roast, wrongTip: "" });

/* ------------------------------------------------------------------ incidents */
const inc = (id, name, mono, strike, intel, terse, why, counters, extra = {}) => ({
  id, name, mono, strike, intel, terse, why, counters, ...extra,
});

/* ------------------------------------------------------------------ ambient traffic */
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
const uid = (rng) => Math.floor(rng() * 0xffffff).toString(16).padStart(6, "0");

/* ------------------------------------------------------------------ the rotation */
export const GAME_LEVELS = {
  "07-job-scheduler": {
    codename: "batch-prod-east",
    tagline: "Ten thousand jobs a minute, one worker, zero leases.",
    cards: [
      card("leases", "Visibility Leases", "LEASE", "resilience", 5, ["q"],
        "Jobs are leased with a timeout + heartbeats instead of handed over forever.",
        "A lease is a promise with an expiry. When the holder stops heartbeating, the queue takes the job back.",
        "Leases are handed out by the Queue — that is where work is claimed.",
        all(set("q", "leaseTimeoutMs", 2500), set("w1", "heartbeatEnabled", true))),
      card("standby", "Standby Worker", "+WRK", "capacity", 5, ["q"],
        "Plug a second worker into the queue so there is someone to fail over to.",
        "An expired lease is only useful if another consumer exists to pick the job up.",
        "Workers pull from the Queue — plug the standby in there.",
        addFromReference("w2"), { kind: "component" }),
      card("dlq", "Dead-Letter Queue", "DLQ", "flow", 4, ["q"],
        "After 3 failed attempts a job is parked in dlq_jobs instead of retried forever.",
        "Poison messages must leave the hot path. Bounded retries + a DLQ turn an infinite loop into a ticket.",
        "Retries are counted where the job is redelivered: the Queue.",
        set("q", "dlqEnabled", true)),
      card("fair", "Fair Tenant Queue", "DRR", "flow", 5, ["q"],
        "Round-robin across tenants instead of one global FIFO line.",
        "FIFO is fair to jobs, not to tenants. Per-tenant sub-queues stop one whale from starving everyone.",
        "Scheduling order is decided by the Queue.",
        all(set("q", "mode", "fair_tenant_queue"), relabel("q", "Fair Tenant Queue"))),
      card("idem", "Idempotent Submit", "IDEM", "safety", 4, ["api"],
        "The API remembers Idempotency-Keys and returns the original job on a retry.",
        "Clients WILL retry. The write path has to recognise a request it has already accepted.",
        "Duplicates must be caught where the request is accepted: the Job API.",
        set("api", "idempotencyEnabled", true)),
      decoy("bigger_box"), decoy("blind_retries"),
    ],
    incidents: [
      inc("crash_worker", "Worker Crash Mid-Job", "KILL", "w1",
        "Worker 1 will be killed halfway through a job. Someone else has to finish it.",
        "process death · in-flight work",
        "A job handed to a dead worker is lost unless the claim expires (lease) AND another worker exists to take it.",
        [["leases", "standby"]], { fault: { node: "w1", patch: { crashed: true } } }),
      inc("poison_dlq", "Poison Job", "POISON", "q",
        "A job that crashes every worker that touches it is about to be submitted.",
        "poison message · redelivery loop",
        "Unbounded redelivery lets one bad payload eat the fleet. Cap attempts and dead-letter it.",
        [["dlq"]]),
      inc("noisy_tenant", "Noisy Tenant Flood", "FLOOD", "q",
        "Team Whale is about to dump 8 jobs ahead of Team Small's 2.",
        "tenant skew · head-of-line blocking",
        "A shared FIFO lets the biggest tenant set everyone else's latency. Schedule per tenant.",
        [["fair"]]),
      inc("retry_dup", "Client Retry Storm", "RETRY", "api",
        "A client timeout will make it re-send the same submit with the same Idempotency-Key.",
        "at-least-once · duplicate writes",
        "A retried POST created a second job. Keys only help if the server actually checks them.",
        [["idem"]], { custom: true }),
    ],
    ambient: (rng, seq) => ({
      method: "POST", path: "/v1/jobs", headers: { "Idempotency-Key": `idem_${seq}_${uid(rng)}` },
      body: { job_id: `job_${seq}_${uid(rng)}`, tenant_id: pick(rng, ["team_alpha", "team_beta", "team_gamma"]), type: pick(rng, ["resize-images", "transcode", "send-digest"]) },
    }),
    ambientOk: (tr) => tr.status < 300 && tr.response?.status === "DONE",
  },

  "08-rate-limiter": {
    codename: "edge-limiter",
    tagline: "Two gateways, one counter, and a GET-then-DECR between them.",
    cards: [
      card("lua", "Atomic Lua Bucket", "LUA", "safety", 6, ["cache"],
        "Check-and-decrement runs as one atomic script inside Redis.",
        "Check-then-act across two processes is a race. Make the check and the act one indivisible operation at the store.",
        "Atomicity has to live where the counter lives: the Redis store.",
        all(set("cache", "mode", "redis_lua_limiter"), relabel("cache", "Redis Lua Cluster"), (g) => {
          for (const id of ["gw1", "gw2"]) {
            const n = g.nodes.find((x) => x.id === id);
            if (n && n.config.rateLimitMode !== "local_batch_lease") n.config.rateLimitMode = "atomic_token_bucket";
          }
        })),
      card("failopen", "Explicit Fail-Open", "OPEN", "resilience", 4, ["gw1", "gw2"],
        "If the limiter store is down, allow traffic and flag it degraded — never 500.",
        "Every dependency needs a decided failure mode. For a public API, a dead limiter should not be a dead API.",
        "The failure policy belongs to whoever calls the store: the Gateways.",
        all(set("gw1", "failPolicy", "fail_open"), set("gw2", "failPolicy", "fail_open"))),
      card("batch", "Local Batch Leases", "BATCH", "capacity", 5, ["gw1", "gw2"],
        "Gateways lease tokens from Redis in batches and spend them locally.",
        "One atomic round-trip buys many local decisions: the hot path stops paying Redis latency on every request.",
        "Tokens are spent at the edge — the Gateways hold the local lease.",
        all(set("gw1", "rateLimitMode", "local_batch_lease"), set("gw2", "rateLimitMode", "local_batch_lease"))),
      decoy("global_mutex"), decoy("raise_timeout"),
    ],
    incidents: [
      inc("race", "Two-Gateway Race", "RACE", "cache",
        "Gateway A and B will both read the last token at the same instant.",
        "check-then-act · two writers",
        "Both gateways saw remaining=1 and both decremented. Only an atomic take at the store closes the window.",
        [["lua"], ["batch"]]),
      inc("store_down", "Redis Outage", "DOWN", "cache",
        "The limiter's Redis store is about to drop off the network.",
        "dependency loss · undefined policy",
        "With no failure policy the gateway threw 500s — the limiter took the whole API down with it.",
        [["failopen"]], { fault: { node: "cache", patch: { crashed: true } } }),
      inc("brownout", "Redis Brownout +400ms", "SLOW", "cache",
        "Redis is about to get slow — 400 ms on every round-trip.",
        "slow dependency · hot-path RTT",
        "A limiter that calls Redis on every request inherits Redis's latency on every request.",
        [["batch"]], { custom: true, fault: { node: "cache", patch: { latencyMs: 400 } } }),
    ],
    ambient: (rng) => ({
      method: "POST", path: "/v1/check", headers: { "X-API-Key": `key_${Math.floor(rng() * 30)}` }, body: { cost: 1 },
      simOptions: { gatewayId: rng() < 0.5 ? "gw1" : "gw2" },
    }),
  },

  "10-corpus-search": {
    codename: "search-fanout",
    tagline: "Scatter, gather, and wait for the slowest shard forever.",
    cards: [
      card("replica", "Shard Replica", "+REP", "capacity", 6, ["s2", "coord"],
        "Stand up a second copy of Shard B for the coordinator to fall back on.",
        "You cannot route around a shard that has no twin. Redundancy is the precondition for failover and hedging.",
        "Replicate the shard itself (Shard B) or wire it from the Coordinator.",
        addFromReference("s2r"), { kind: "component" }),
      card("hedge", "Hedged Requests", "HEDGE", "resilience", 4, ["coord"],
        "After the p95 delay, fire a second copy of the query at a replica and take the first answer.",
        "Tail latency is dominated by the slowest call. A hedge trades a little load for a much shorter tail.",
        "Hedging is a fan-out decision: the Search Coordinator makes it.",
        set("coord", "hedgedRequestsEnabled", true)),
      card("partial", "Partial Results", "PART", "resilience", 3, ["coord"],
        "If a shard is gone, answer with what you have and flag it — don't fail the whole query.",
        "Degrade, don't die. Most search callers prefer 90% of the results now over a 503.",
        "The gather step lives in the Search Coordinator.",
        set("coord", "allowPartialResults", true)),
      card("stream", "Index Stream", "+LOG", "flow", 5, ["coord"],
        "Writes go to a partitioned log that every shard consumes — near-real-time indexing.",
        "Decouple the write from the index build. A log gives ordering, replay, and back-pressure for free.",
        "Documents enter through the Coordinator — the stream hangs off it.",
        addFromReference("q"), { kind: "component" }),
      decoy("bigger_box"), decoy("raise_timeout"),
    ],
    incidents: [
      inc("slow_shard", "Slow Shard +400ms", "SLOW", "s2",
        "Shard B is about to start answering 400 ms late. The SLA is 180 ms.",
        "tail latency · straggler",
        "Scatter-gather is as slow as its slowest shard. A hedge needs a replica to hedge to.",
        [["replica", "hedge"]], { fault: { node: "s2", patch: { latencyMs: 400 } } }),
      inc("shard_crash", "Shard Crash", "KILL", "s2",
        "Shard B is about to go down hard.",
        "partition loss · all-or-nothing gather",
        "One dead shard failed every query. Either fail over to a replica or return partial results.",
        [["partial"], ["replica"]], { fault: { node: "s2", patch: { crashed: true } } }),
      inc("nrt_index", "Fresh Doc, Stale Index", "STALE", "coord",
        "A document will be written and searched for a moment later.",
        "write→read freshness",
        "The doc was saved but never reached the shards. Indexing needs its own pipeline.",
        [["stream"]]),
    ],
    ambient: (rng) => ({ method: "GET", path: "/v1/search", query: { q: pick(rng, ["raft", "hashing", "consensus", "cache", "quorum", "latency"]), k: 5 } }),
    ambientOk: (tr) => tr.status === 200 && tr.violations.length === 0 && Number(tr.response?.max_shard_latency_ms ?? 0) < 180,
  },

  "11-chat-delivery": {
    codename: "chat-fanout",
    tagline: "Mobile clients, flaky radios, and a server that believes every packet is new.",
    cards: [
      card("dedup", "Client Msg-ID Dedup", "DEDUP", "safety", 5, ["svc"],
        "The server treats client_msg_id as an idempotency key: a resend returns the original message.",
        "The network can only promise at-least-once. Exactly-once is at-least-once plus a dedup key.",
        "Dedup happens where the message is committed: the Chat Service.",
        set("svc", "idempotencyEnabled", true)),
      card("gap", "Gap Catch-up Sync", "SYNC", "resilience", 5, ["cli"],
        "On reconnect the client asks the store for everything after its last seen seq.",
        "Sockets are a hint, the log is the truth. A reconnecting client must pull the gap from durable storage.",
        "The reconnect protocol starts at the Chat Clients.",
        set("cli", "gapCatchupOnReconnect", true)),
      card("pubsub", "Presence PubSub", "+PUB", "flow", 4, ["svc"],
        "A pub/sub broker so any gateway can fan a message out to any socket.",
        "Once there is more than one gateway, delivery needs a bus between them.",
        "The Chat Service publishes — wire the broker from there.",
        addFromReference("pub"), { kind: "component", bonus: true }),
      decoy("sticky_sessions"), decoy("blind_retries"),
    ],
    incidents: [
      inc("dedup", "Duplicate Send", "DUP", "svc",
        "A phone on bad Wi-Fi will send the same message twice.",
        "at-least-once · duplicate writes",
        "The retry was stored as a second message. Dedup on the client-generated ID at commit time.",
        [["dedup"]]),
      inc("gap_catchup", "Reconnect Gap", "GAP", "cli",
        "A client will drop offline for three messages, then reconnect.",
        "disconnect · missed events",
        "Messages sent while the socket was down were never delivered. Sync from the store on reconnect.",
        [["gap"]]),
    ],
    ambient: (rng, seq) => ({
      method: "POST", path: "/v1/chat/messages",
      body: { conversation_id: pick(rng, ["conv_eng", "conv_ops", "conv_oncall"]), client_msg_id: `m_${seq}_${uid(rng)}`, sender: pick(rng, ["alice", "bob", "carol"]), body: pick(rng, ["ack", "looking", "is it DNS?", "rolling back", "lgtm"]) },
    }),
  },

  "12-versioned-pastebin": {
    codename: "docs-store",
    tagline: "Every 500 KB paste goes straight into a SQLite row. Twice.",
    cards: [
      card("blob", "Blob Offload", "+S3", "capacity", 6, ["api"],
        "Large bodies go to object storage; SQLite keeps only a pointer.",
        "Databases are for metadata. Big immutable bytes belong in a blob store, referenced by key.",
        "The Docs API decides where bytes go — wire the store from there.",
        addFromReference("s3", { contentAddressed: false }), { kind: "component" }),
      card("addr", "Content Addressing", "SHA", "capacity", 4, ["s3"],
        "Blobs are keyed by the SHA-256 of their content, so identical bytes are stored once.",
        "If the key IS the hash, dedup, integrity checks and immutability all come for free.",
        "Addressing is a property of the Blob Store — deploy Blob Offload first.",
        all(set("s3", "contentAddressed", true), relabel("s3", "CAS Blob Store (S3)"))),
      card("cas", "Optimistic CAS", "CAS", "safety", 4, ["api"],
        "A save must name the version it was based on; a stale base gets 409 Conflict.",
        "Last-write-wins silently destroys work. Compare-and-swap makes the conflict visible instead.",
        "The version check guards the write path: the Docs API.",
        set("api", "optimisticCasEnabled", true)),
      decoy("bigger_box"), decoy("cron_cleanup"),
    ],
    incidents: [
      inc("offload", "500 KB Paste", "BLOAT", "db",
        "Someone is about to save a 500 KB document.",
        "large payload · hot store",
        "Half a megabyte went inline into a SQLite row. Offload large bodies and store a pointer.",
        [["blob"]]),
      inc("cas", "Concurrent Editors", "LWW", "api",
        "Alice and Bob will both save on top of version 1.",
        "lost update · last-write-wins",
        "Bob's stale save silently overwrote Alice's. Require expected_version and reject stale writers.",
        [["cas"]]),
      inc("cas_dedup", "Identical Re-Upload", "DUP", "db",
        "The same 500 KB document is about to be saved twice.",
        "duplicate bytes · storage cost",
        "Identical content was stored twice. Key blobs by content hash and the second write is free.",
        [["blob", "addr"]]),
    ],
    ambient: (rng, seq) => ({
      method: "POST", path: "/v1/docs/versions",
      body: { doc_id: `note_${seq}_${uid(rng)}`, expected_version: 0, commit_message: "autosave", content: `note ${uid(rng)}`, simulated_bytes: 400 + Math.floor(rng() * 1200) },
    }),
  },

  "13-live-log-streamer": {
    codename: "ci-logtail",
    tagline: "A build log streamed over a socket that forgets everything it ever sent.",
    cards: [
      card("stream", "Stream Buffer", "+XADD", "flow", 5, ["api", "w"],
        "The worker appends every chunk to a Redis Stream instead of straight into a socket.",
        "A live stream you cannot re-read is a stream you cannot resume. Buffer it in a replayable log.",
        "Both the Runs API and the Build Worker talk to the stream.",
        addFromReference("stream"), { kind: "component" }),
      card("resume", "Resumable SSE", "LAST-ID", "resilience", 5, ["gw", "cli"],
        "The client reconnects with Last-Event-ID and the gateway replays from that offset.",
        "Resumption is a cursor the client owns plus a log the server can seek in.",
        "Resume is a contract between the Browser and the Gateway.",
        all(set("cli", "reconnectWithLastEventId", true), set("gw", "streamingMode", "resumable_stream"), relabel("gw", "SSE Gateway"))),
      card("cancel", "Cooperative Cancel", "STOP", "capacity", 4, ["w"],
        "The worker checks a cancel flag between chunks and stops when it is set.",
        "You cannot kill work from outside safely. The worker has to look up and notice.",
        "Only the Build Worker can stop its own loop.",
        set("w", "activeCancelCheck", true)),
      decoy("sticky_sessions"), decoy("more_logging"),
    ],
    incidents: [
      inc("wifi_drop", "Wi-Fi Drop Mid-Stream", "DROP", "cli",
        "A viewer's connection will drop for chunks 5–10, then come back.",
        "disconnect · non-replayable stream",
        "The missed chunks were gone for good. Resume needs BOTH a replayable buffer and a Last-Event-ID handshake.",
        [["stream", "resume"]]),
      inc("cancel", "Runaway Build", "RUNAWAY", "w",
        "A user will hit Cancel at chunk 4 of a 10-chunk build.",
        "cancellation · wasted compute",
        "The worker never checked, and burned the whole build after being told to stop.",
        [["cancel"]]),
    ],
    ambient: (rng, seq) => ({ method: "POST", path: "/v1/runs", body: { run_id: `run_${seq}_${uid(rng)}`, target_id: `commit_${uid(rng)}`, total_chunks: 4 } }),
  },

  "17-distributed-cache-routing": {
    codename: "prefix-cache",
    tagline: "Three cache shards, modulo routing, and one very popular key.",
    cards: [
      card("sf", "Singleflight", "1×", "resilience", 4, ["svc"],
        "Concurrent misses for the same key wait on ONE origin read instead of each doing their own.",
        "A cold hot-key turns N requests into N origin reads. Coalesce them: one flies, the rest wait.",
        "Misses are coalesced where they happen: the Cache Proxy.",
        set("svc", "singleflightEnabled", true)),
      card("ring", "Consistent Hash Ring", "RING", "flow", 5, ["gw", "svc"],
        "Route keys on a hash ring with virtual nodes and bounded load.",
        "With modulo routing, losing 1 of N shards remaps nearly every key. A ring only moves the dead shard's keys.",
        "Routing is decided by the Router and the Cache Proxy.",
        all(set("gw", "routingStrategy", "consistent_hash_bounded"), set("svc", "routingStrategy", "consistent_hash_bounded"), relabel("gw", "Affinity Router"))),
      card("l1", "L1 Micro-Cache", "+L1", "capacity", 5, ["svc"],
        "A tiny in-process cache with a 5 s TTL in front of the shards.",
        "The hottest keys should never leave the process. Seconds of staleness buy an enormous hit rate.",
        "L1 lives inside the Cache Proxy's process.",
        addFromReference("l1"), { kind: "component" }),
      decoy("bigger_box"), decoy("restart_all"),
    ],
    incidents: [
      inc("stampede", "Cache Stampede", "HERD", "db",
        "A viral key is about to miss — with 10 requests in flight at once.",
        "thundering herd · cold key",
        "All ten misses hit the origin database at once. Coalesce concurrent misses into one read.",
        [["sf"]]),
      inc("shard_death", "Cache Shard Death", "KILL", "c3",
        "One of the three cache shards is about to die.",
        "membership change · key remap",
        "Modulo remapped almost every key and the whole cache went cold. A hash ring moves only one shard's worth.",
        [["ring"]], { fault: { node: "c3", patch: { crashed: true } } }),
      inc("hotkey_l1", "Viral Hot Key", "HOT", "c1",
        "One key is about to take most of the traffic.",
        "hot key · shard overload",
        "Every read of the hot key still crossed the network to L2. Shield it with an in-process L1.",
        [["l1"]]),
    ],
    ambient: (rng) => ({ method: "GET", path: `/v1/kv/key_${Math.floor(rng() * 14)}` }),
  },

  "18-contention-reservations": {
    codename: "ticket-drop",
    tagline: "One seat, ten thousand buyers, and a lock holder who just fell asleep.",
    cards: [
      card("room", "Virtual Waiting Room", "QUEUE", "capacity", 5, ["gw"],
        "The edge admits a handful of buyers at a time and parks the rest in line.",
        "Shed load before it reaches the database. The cheapest request is the one you never run.",
        "Admission control sits at the front door: the Edge Gateway.",
        all(set("gw", "waitingRoomEnabled", true), relabel("gw", "Waiting Room GW"))),
      card("idem", "Idempotent Confirm", "IDEM", "safety", 4, ["api"],
        "A repeated confirm returns the original result instead of charging again.",
        "Payment webhooks arrive more than once. The confirm step must be safe to replay.",
        "The Reservation API owns the confirm endpoint.",
        set("api", "idempotencyEnabled", true)),
      card("fence_issue", "Fencing Tokens", "TOKEN", "safety", 3, ["api"],
        "Every hold is issued a strictly increasing token.",
        "A lock can't tell you that you lost it. A monotonically increasing token lets storage tell you instead.",
        "Tokens are minted when a hold is granted: the Reservation API.",
        set("api", "fencingTokensEnabled", true)),
      card("fence_enforce", "Storage Fencing", "FENCE", "safety", 3, ["db"],
        "The database rejects any write carrying a token older than the newest it has seen.",
        "The token only protects you if the resource being written actually checks it.",
        "Enforcement has to happen at the resource itself: the Inventory DB.",
        set("db", "fencingEnforced", true)),
      decoy("global_mutex"), decoy("bigger_box"),
    ],
    incidents: [
      inc("flash_sale", "Flash Sale Spike", "SPIKE", "db",
        "Ten buyers are about to hit the same seat in the same second.",
        "thundering herd · hot row",
        "The database took the full spike. Admit a few at the edge, queue the rest.",
        [["room"]]),
      inc("dup_confirm", "Duplicate Confirm Webhook", "DUP", "api",
        "The payment provider will deliver the same confirm webhook twice.",
        "at-least-once · double charge",
        "The second webhook charged the customer again. Confirm must be idempotent.",
        [["idem"]]),
      inc("zombie_fence", "Zombie Lock Holder", "ZOMBIE", "db",
        "Holder A will freeze in a GC pause, lose the hold to B, then wake up and write.",
        "process pause · stale lock",
        "A paused process cannot know its lease expired. Mint a fencing token AND make storage reject old ones.",
        [["fence_issue", "fence_enforce"]]),
    ],
    ambient: (rng) => ({ method: "POST", path: "/v1/holds", body: { item_id: `seat_${pick(rng, ["B", "C", "D", "E", "F"])}${1 + Math.floor(rng() * 40)}`, owner_id: `user_${uid(rng)}` } }),
  },

  "19-metering-metrics-pipeline": {
    codename: "billing-ingest",
    tagline: "Usage events in, invoices out, and every retry is real money.",
    cards: [
      card("idem", "Idempotent Ingest", "IDEM", "safety", 4, ["api"],
        "The ingest path recognises an event_id it has already accepted.",
        "Producers retry. An ingest endpoint must be able to say 'already have it' without counting twice.",
        "Events are accepted at Metering Ingest.",
        set("api", "idempotencyEnabled", true)),
      card("uniq", "UNIQUE Dedup Index", "UNIQ", "safety", 4, ["db"],
        "A unique index on event_id makes the database the final arbiter of 'seen before'.",
        "Application checks race. A uniqueness constraint in the store is the only check that cannot.",
        "The constraint lives in the Billing DB.",
        set("db", "uniqueDedupIndex", true)),
      card("ledger", "Immutable Ledger", "SEAL", "safety", 5, ["api", "db"],
        "A sealed invoice never changes; late events become separate adjustment lines.",
        "Money you have already told a customer about is history. Corrections are new entries, never edits.",
        "Sealing is enforced on the write path into Billing.",
        set("api", "immutableInvoiceLedger", true)),
      card("log", "Partitioned Log", "+LOG", "flow", 4, ["api"],
        "Buffer events in a durable, replayable log between ingest and the ledger.",
        "A log decouples producers from the ledger and lets you rebuild rollups by replaying.",
        "Ingest writes to the log — wire it from Metering Ingest.",
        addFromReference("q"), { kind: "component", bonus: true }),
      decoy("cron_cleanup"), decoy("blind_retries"),
    ],
    incidents: [
      inc("dup_storm", "Retry Storm ×3", "RETRY", "api",
        "The inference fleet is about to deliver every usage event three times.",
        "at-least-once · double billing",
        "The customer was billed three times. Dedup at ingest AND back it with a unique index.",
        [["idem", "uniq"]]),
      inc("sealed_late", "Late Event After Seal", "LATE", "db",
        "An invoice will be sealed — and then a late event for it will arrive.",
        "late data · closed period",
        "The late event rewrote an invoice the customer had already seen. Seal it; post an adjustment.",
        [["ledger"]]),
    ],
    ambient: (rng, seq) => ({ method: "POST", path: "/v1/usage", body: { event_id: `usage:${seq}_${uid(rng)}:v1`, org_id: pick(rng, ["org_acme", "org_globex", "org_initech"]), tokens: 200 + Math.floor(rng() * 3000), cost_cents: 1 + Math.floor(rng() * 20) } }),
  },

  "20-multi-tenant-authz": {
    codename: "authz-plane",
    tagline: "A permission cache that never heard about the revocation.",
    cards: [
      card("zookie", "Zookie Tokens", "ZOOKIE", "safety", 4, ["api", "cli"],
        "Clients carry a minimum-revision token; the API refuses to answer from anything older.",
        "'Is this cache fresh enough?' needs a number. The zookie is the client saying: at least this new.",
        "The token travels from the App into the AuthZ API.",
        all(set("cli", "passMinRevisionZookie", true), set("api", "authzEnforcement", "zookie_watermark"), relabel("cache", "Watermark Cache"))),
      card("watermark", "Revision Watermarks", "REV", "safety", 4, ["az"],
        "Every tuple write bumps a monotonic revision the store can be asked about.",
        "Freshness checks need a clock. The tuple store's revision counter is that clock.",
        "Revisions are minted by the Tuple Store.",
        all(set("az", "watermarkEnabled", true), relabel("az", "Zanzibar SQLite"))),
      card("acl", "Query-Time ACL Filter", "ACL", "safety", 4, ["az"],
        "Search results are filtered against live tuples at query time — no reindex.",
        "Baking permissions into an index means a revoke waits for a reindex. Filter at read time instead.",
        "The filter joins against the Tuple Store.",
        set("az", "zeroReindexAcl", true)),
      card("closed", "Fail-Closed AuthZ", "DENY", "resilience", 4, ["api"],
        "If the tuple store is unreachable, the answer is 403.",
        "For authorization, 'I don't know' must mean 'no'.",
        "The AuthZ API is what answers — it owns the default.",
        set("api", "authzFailClosed", true)),
      decoy("raise_timeout"), decoy("more_logging"),
    ],
    incidents: [
      inc("revoke_zookie", "Stale Allow After Revoke", "STALE", "cache",
        "Alice is about to be removed from team:eng — while her 'allowed' is still cached.",
        "revocation · stale cache",
        "The cache kept saying yes. A zookie needs a watermark to compare against — and vice versa.",
        [["zookie", "watermark"]]),
      inc("search_acl", "Search Leak", "LEAK", "az",
        "A revoked user is about to run a search.",
        "derived data · stale permissions",
        "Search still returned the secret doc. Check permissions at query time against live tuples.",
        [["acl"], ["zookie"]]),
      inc("fail_closed", "Tuple Store Outage", "DOWN", "az",
        "The tuple store is about to crash mid-check.",
        "dependency loss · default allow",
        "With the store down the API said 'allowed'. An authorization system must fail closed.",
        [["closed"]], { fault: { node: "az", patch: { crashed: true } } }),
    ],
    ambient: (rng) => ({ method: "POST", path: "/v1/authz/check", body: { subject: pick(rng, ["user:alice", "user:alice", "user:bob"]), object: pick(rng, ["doc:secret", "doc:public"]) } }),
  },

  "21-durable-workflows": {
    codename: "checkout-saga",
    tagline: "Reserve, charge, ship — and a worker that can die between any two of them.",
    cards: [
      card("idem", "Side-Effect Keys", "KEY", "safety", 5, ["w", "ext"],
        "Every external call carries a deterministic idempotency key the provider honours.",
        "You cannot make a crash-then-retry not happen. You can make the retry a no-op.",
        "The key is sent by the Workflow Worker and honoured by the Payment API.",
        all(set("w", "externalIdempotencyEnabled", true), set("ext", "externalIdempotencyEnabled", true))),
      card("saga", "Saga Compensations", "SAGA", "resilience", 5, ["api"],
        "When a step fails for good, completed steps are undone in reverse order.",
        "There is no distributed rollback. There are only compensating actions you run yourself.",
        "The Workflow Engine drives the saga.",
        set("api", "sagaCompensationEnabled", true)),
      card("ckpt", "Step Checkpoints", "CKPT", "resilience", 4, ["w", "db"],
        "Each finished step is recorded durably; a restart resumes after the last checkpoint.",
        "Durable execution is replay: re-run the workflow, skip what history says is already done.",
        "Checkpoints are written by the Worker into History.",
        set("w", "stepCheckpointEnabled", true)),
      decoy("blind_retries"), decoy("restart_all"),
    ],
    incidents: [
      inc("crash_side_effect", "Crash After Charge", "CRASH", "w",
        "The worker will die right after charging the card — before recording that it did.",
        "crash window · external side effect",
        "The retry charged the card again. The side effect itself must be idempotent.",
        [["idem"]]),
      inc("saga_rollback", "Shipping Fails For Good", "FAIL", "w",
        "Step 3 (ship_order) will fail permanently, after the card is already charged.",
        "partial failure · no rollback",
        "Inventory stayed reserved and the card stayed charged. Run compensations in reverse.",
        [["saga"]]),
      inc("resume_replay", "Engine Restart At Step 3", "REPLAY", "db",
        "The worker will restart at the last step of a workflow that already charged the card.",
        "restart · re-execution",
        "The restart re-ran steps that had already finished. Checkpoint each step and resume from history.",
        [["ckpt"]], { custom: true }),
    ],
    ambient: (rng, seq) => ({ method: "POST", path: "/v1/workflows", body: { workflow_id: `wf_${seq}_${uid(rng)}`, input: { amount_cents: 900 + Math.floor(rng() * 9000) } } }),
    ambientOk: (tr) => tr.status < 300 && tr.response?.status === "COMPLETED" && tr.violations.length === 0,
    retrySafe: (tr) => tr.violations.length === 0, // a re-run is harmless only once the side effect is idempotent
  },

  "22-replicated-kv-store": {
    codename: "kv-quorum",
    tagline: "One primary, two async replicas, and an ack that means less than you think.",
    cards: [
      card("quorum", "Quorum Writes", "W=2", "safety", 6, ["coord"],
        "A write is acknowledged only after a majority of replicas have it.",
        "An ack from one node is a promise one node can break. Durability is a majority.",
        "The KV Coordinator decides when a write is 'done'.",
        all(set("coord", "quorumWrite", true), set("r1", "syncReplication", true), set("r1", "replicationLagMs", 0), set("r2", "syncReplication", true), set("r2", "replicationLagMs", 0))),
      card("term", "Term Fencing", "TERM", "safety", 5, ["coord"],
        "Every write carries the leader's term; anything from an older term is rejected.",
        "A deposed leader doesn't know it was deposed. The term number is how everyone else tells it.",
        "Terms are checked by the KV Coordinator on every write.",
        set("coord", "termFencingEnabled", true)),
      card("strong", "ReadIndex Reads", "READ", "safety", 4, ["cli", "coord"],
        "Reads confirm leadership / commit index before answering — no follower guesses.",
        "A follower can only tell you what it has heard. Linearizable reads have to ask the leader's commit index.",
        "Read mode is chosen by the Clients (and served by the Coordinator).",
        set("cli", "readMode", "strong")),
      decoy("bigger_box"), decoy("sticky_sessions"),
    ],
    incidents: [
      inc("primary_death", "Primary Dies After Ack", "KILL", "p1",
        "The primary will acknowledge a write, then die before replicating it.",
        "leader loss · async replication",
        "The acknowledged write vanished with the primary. Ack only after a quorum has it.",
        [["quorum"]], { fault: { node: "p1", patch: { crashed: true } } }),
      inc("split_brain", "Split-Brain Zombie Leader", "ZOMBIE", "p1",
        "The old leader will be partitioned away, a new one elected — and then the old one will write.",
        "partition · two leaders",
        "The stale leader overwrote the new term's data. Fence writes by term.",
        [["term"]]),
      inc("stale_read", "Stale Follower Read", "STALE", "r1",
        "Replicas are about to lag behind a fresh write that a client immediately reads back.",
        "replication lag · read-your-writes",
        "The follower served the old value. Read through the leader's commit index, or replicate synchronously.",
        [["strong"], ["quorum"]], { fault: { node: "r1", patch: { latencyMs: 300 } } }),
    ],
    ambient: (rng) => {
      const key = `cfg_${Math.floor(rng() * 12)}`;
      return rng() < 0.55
        ? { method: "PUT", path: `/v1/kv/${key}`, body: { key, value: `v_${uid(rng)}` } }
        : { method: "GET", path: `/v1/kv/${key}`, query: { mode: "strong" } };
    },
    ambientOk: (tr) => tr.status < 500 && tr.violations.length === 0,
  },
};

/**
 * Fleet patches: a card dropped on one component that really reconfigures several. The board shows
 * the rollout ring and the installed pip on every one of them.
 */
const FLEETS = {
  "07-job-scheduler": { leases: ["q", "w1"] },
  "08-rate-limiter": { lua: ["cache", "gw1", "gw2"], failopen: ["gw1", "gw2"], batch: ["gw1", "gw2"] },
  "13-live-log-streamer": { resume: ["cli", "gw"] },
  "17-distributed-cache-routing": { ring: ["gw", "svc"] },
  "19-metering-metrics-pipeline": { ledger: ["api"] },
  "20-multi-tenant-authz": { zookie: ["cli", "api"] },
  "21-durable-workflows": { idem: ["w", "ext"], ckpt: ["w"] },
  "22-replicated-kv-store": { quorum: ["coord", "r1", "r2"], strong: ["cli"] },
};
for (const [levelId, fleets] of Object.entries(FLEETS)) {
  for (const [cardId, nodes] of Object.entries(fleets)) GAME_LEVELS[levelId].cards.find((c) => c.id === cardId).fleet = nodes;
}

/** Order of the rotation, in three tiers. */
export const ROTATION = [
  { tier: 1, name: "Week 1 · Shadowing", unlock: 0, levels: ["07-job-scheduler", "08-rate-limiter", "11-chat-delivery", "12-versioned-pastebin"] },
  { tier: 2, name: "Week 2 · Primary", unlock: 2, levels: ["10-corpus-search", "13-live-log-streamer", "17-distributed-cache-routing", "19-metering-metrics-pipeline"] },
  { tier: 3, name: "Week 3 · Staff Rotation", unlock: 5, levels: ["18-contention-reservations", "20-multi-tenant-authz", "21-durable-workflows", "22-replicated-kv-store"] },
];

export const DIFFICULTIES = {
  junior: { id: "junior", name: "Shadow", blurb: "Long warnings, slow burn, drop targets light up.", income: 0.26, burn: 0.7, hit: 0.8, lead: 48, gap: 60, assist: true, terse: false, scoreMult: 1, freeHints: true },
  senior: { id: "senior", name: "Primary", blurb: "The real thing. You place the patch; you pay for hints.", income: 0.215, burn: 1, hit: 1, lead: 38, gap: 52, assist: false, terse: false, scoreMult: 1.25, freeHints: false },
  staff: { id: "staff", name: "Staff", blurb: "Terse pages, fast chaos, no hand-holding.", income: 0.19, burn: 1.3, hit: 1.2, lead: 26, gap: 44, assist: false, terse: true, scoreMult: 1.75, freeHints: false },
};

/** Gauntlet perks — each is a pure modifier on the shift parameters. `risk: true` perks trade safety for score multipliers. */
export const PERKS = {
  canary: { id: "canary", name: "Canary Pipeline", mono: "CNRY", blurb: "Deploys roll out 45% faster.", mod: (p) => { p.deployMult *= 0.55; } },
  coffee: { id: "coffee", name: "Cold Brew IV", mono: "CAF", blurb: "+30% deploy-point income.", mod: (p) => { p.income *= 1.3; } },
  blameless: { id: "blameless", name: "Blameless Culture", mono: "BLM", blurb: "A breach costs 40% less error budget up front.", mod: (p) => { p.hit *= 0.6; } },
  runbooks: { id: "runbooks", name: "Runbook Wiki", mono: "WIKI", blurb: "Runbook hints are free.", mod: (p) => { p.freeHints = true; } },
  flags: { id: "flags", name: "Feature Flags", mono: "FLAG", blurb: "Start every shift with +6 deploy points.", mod: (p) => { p.startEnergy += 6; } },
  observability: { id: "observability", name: "Observability Stack", mono: "O11Y", blurb: "Incidents show up on the radar 40% earlier.", mod: (p) => { p.lead = Math.round(p.lead * 1.4); } },
  pairing: { id: "pairing", name: "Pair On-Call", mono: "PAIR", blurb: "Open incidents burn 30% slower.", mod: (p) => { p.burn *= 0.7; } },
  capacity: { id: "capacity", name: "Capacity Reserve", mono: "CAP", blurb: "Deploy-point cap +8.", mod: (p) => { p.energyCap += 8; } },
  discount: { id: "discount", name: "Platform Team", mono: "PLAT", blurb: "Every patch costs 1 less (min 1).", mod: (p) => { p.discount += 1; } },
  monkey: { id: "monkey", name: "Chaos Monkey Contract", mono: "MNKY", risk: true, mult: 1.5, blurb: "Incidents arrive 20% sooner. Score ×1.5.", mod: (p) => { p.gap = Math.max(22, Math.round(p.gap * 0.8)); p.scoreMult *= 1.5; } },
  glass_cannon: { id: "glass_cannon", name: "Glass Cannon", mono: "GLAS", risk: true, mult: 1.6, blurb: "Deploys 35% faster & −1 ⚡ cost, but breaches hit +60% harder. Score ×1.6.", mod: (p) => { p.deployMult *= 0.65; p.discount += 1; p.hit *= 1.6; p.scoreMult *= 1.6; } },
  burn_wiki: { id: "burn_wiki", name: "Burn the Wiki", mono: "BURN", risk: true, mult: 1.45, blurb: "Runbook hints disabled & radar lead −20%. Score ×1.45.", mod: (p) => { p.noHints = true; p.lead = Math.max(12, Math.round(p.lead * 0.8)); p.scoreMult *= 1.45; } },
  skeleton_crew: { id: "skeleton_crew", name: "Skeleton Crew", mono: "SKEL", risk: true, mult: 1.5, blurb: "Start with −3 ⚡ & −20% deploy-point income. Score ×1.5.", mod: (p) => { p.startEnergy = Math.max(2, p.startEnergy - 3); p.income *= 0.8; p.scoreMult *= 1.5; } },
  double_storm: { id: "double_storm", name: "Double Storm", mono: "STRM", risk: true, mult: 1.6, blurb: "Chaos Storm fires twice as fast & burns +35% faster. Score ×1.6.", mod: (p) => { p.stormGap = Math.max(4, Math.round(p.stormGap * 0.5)); p.burn *= 1.35; p.scoreMult *= 1.6; } },
  ship_friday: { id: "ship_friday", name: "Ship on Friday", mono: "FRI!", risk: true, mult: 1.55, blurb: "Rollouts 55% faster, but every shift starts with a live bad deploy in prod. Score ×1.55.", mod: (p) => { p.deployMult *= 0.45; p.startDecoys += 1; p.scoreMult *= 1.55; } },
};

/** Pre-run Chaos Week SLA Pacts (heat modifiers): optional escalations that stack multiplicatively onto scoreMult. */
export const MODIFIERS = {
  black_friday: {
    id: "black_friday", name: "Black Friday Surge", mono: "BFCM", mult: 1.35,
    blurb: "Incidents arrive 25% faster and hit 25% harder.",
    mod: (p) => { p.gap = Math.max(22, Math.round(p.gap * 0.75)); p.hit *= 1.25; p.scoreMult *= 1.35; },
  },
  deploy_freeze: {
    id: "deploy_freeze", name: "Change Freeze", mono: "FRZ", mult: 1.3,
    blurb: "Rollouts take 50% longer and every patch costs +1 ⚡.",
    mod: (p) => { p.deployMult *= 1.5; p.discount -= 1; p.scoreMult *= 1.3; },
  },
  pager_fog: {
    id: "pager_fog", name: "Blind Pager", mono: "FOG", mult: 1.35,
    blurb: "Radar warning cut nearly in half, terse pages, no runbook hints.",
    mod: (p) => { p.lead = Math.max(12, Math.round(p.lead * 0.55)); p.terse = true; p.noHints = true; p.scoreMult *= 1.35; },
  },
  five_nines: {
    id: "five_nines", name: "Five Nines SLA", mono: "99.999", mult: 1.4,
    blurb: "Open breaches burn 50% faster; only +5% budget recovery between shifts.",
    mod: (p) => { p.burn *= 1.5; p.healBetween = Math.min(p.healBetween, 5); p.scoreMult *= 1.4; },
  },
  budget_cuts: {
    id: "budget_cuts", name: "Cloud Budget Cuts", mono: "CUT$", mult: 1.3,
    blurb: "Start with −3 ⚡ and earn 25% fewer deploy points.",
    mod: (p) => { p.startEnergy = Math.max(2, p.startEnergy - 3); p.income *= 0.75; p.scoreMult *= 1.3; },
  },
  legacy_debt: {
    id: "legacy_debt", name: "Inherited Tech Debt", mono: "DEBT", mult: 1.35,
    blurb: "Every shift starts with a random bad deploy already live in prod — spot and roll it back.",
    mod: (p) => { p.startDecoys += 1; p.scoreMult *= 1.35; },
  },
};

export const LEVELS_01_06 = [
  {
    id: "07-job-scheduler",
    code: "P01",
    title: "Job Scheduler & Batch Queue",
    axis: "Async Work & Fair Queuing",
    invariant: "Leases + heartbeats, at-least-once retries + DLQ, multi-tenant fair queues",
    difficulty: "Senior / Staff+",
    xpReward: 400,
    prompt:
      "Design a system that runs background jobs for many teams on a shared pool of machines. Survive worker crashes mid-job without stuck tasks, isolate poison jobs into a DLQ, and prevent one noisy team from starving everyone else.",
    scaleNumbers: ["10k jobs/min peak", "1,000+ tenants", "Max lease 60s · 3 retries -> DLQ"],
    sampleRequests: [
      {
        label: "Submit Image Job",
        method: "POST",
        path: "/v1/jobs",
        body: { tenant_id: "team_alpha", type: "resize-images", payload: { count: 12 }, idempotency_key: "req_img_1" },
      },
      {
        label: "Submit Poison Job",
        method: "POST",
        path: "/v1/jobs",
        body: { tenant_id: "team_beta", type: "bad-codec", poison: true, idempotency_key: "req_poison_1" },
      },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Team Clients", note: "POST /v1/jobs", x: 24, y: 180, config: { sendIdempotencyKey: true } },
        { id: "api", type: "service", label: "Job API", note: "Persists & enqueues", x: 276, y: 180, config: { role: "job_api", idempotencyEnabled: false } },
        {
          id: "db",
          type: "database",
          label: "Jobs SQLite DB",
          note: "jobs + dlq_jobs",
          x: 516,
          y: 60,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT,
  status TEXT DEFAULT 'QUEUED',
  attempts INTEGER DEFAULT 0,
  lease_owner TEXT,
  idempotency_key TEXT
);
CREATE TABLE dlq_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  reason TEXT
);`,
          },
        },
        {
          id: "q",
          type: "queue",
          label: "Job Queue",
          note: "FIFO · no DLQ yet",
          x: 516,
          y: 264,
          config: { mode: "fifo", leaseTimeoutMs: 0, maxAttempts: 3, dlqEnabled: false },
        },
        { id: "w1", type: "worker", label: "Worker 1", note: "Single worker", x: 756, y: 264, config: { role: "job_worker", heartbeatEnabled: false } },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "Submit job" },
        { id: "e2", from: "api", to: "db", label: "INSERT job" },
        { id: "e3", from: "api", to: "q", label: "Enqueue" },
        { id: "e4", from: "q", to: "w1", label: "Pull job" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Team Clients", note: "Idempotency-Key", x: 24, y: 180, config: { sendIdempotencyKey: true } },
        { id: "api", type: "service", label: "Job API", note: "Idempotent submit", x: 276, y: 180, config: { role: "job_api", idempotencyEnabled: true } },
        {
          id: "db",
          type: "database",
          label: "Jobs SQLite DB",
          note: "jobs + dlq_jobs",
          x: 516,
          y: 48,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT,
  status TEXT DEFAULT 'QUEUED',
  attempts INTEGER DEFAULT 0,
  lease_owner TEXT,
  idempotency_key TEXT UNIQUE
);
CREATE TABLE dlq_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  reason TEXT
);`,
          },
        },
        {
          id: "q",
          type: "queue",
          label: "Fair Tenant Queue",
          note: "Leases + DRR + DLQ",
          x: 516,
          y: 252,
          config: { mode: "fair_tenant_queue", leaseTimeoutMs: 2500, maxAttempts: 3, dlqEnabled: true },
        },
        { id: "w1", type: "worker", label: "Worker 1", note: "Heartbeat lease", x: 768, y: 168, config: { role: "job_worker", heartbeatEnabled: true } },
        { id: "w2", type: "worker", label: "Worker 2", note: "Failover pool", x: 768, y: 312, config: { role: "job_worker", heartbeatEnabled: true } },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "Submit job" },
        { id: "e2", from: "api", to: "db", label: "Persist" },
        { id: "e3", from: "api", to: "q", label: "Fair enqueue" },
        { id: "e4", from: "q", to: "w1", label: "Lease + HB" },
        { id: "e5", from: "q", to: "w2", label: "Lease + HB" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Submit & Execute Job", description: "POST /v1/jobs persists to SQLite and a worker completes it (status=DONE).", kind: "happy" },
      { id: "crash_worker", title: "2. Worker Crash Mid-Job", description: "Kill Worker 1 mid-job: lease must expire and a second worker must finish the job.", kind: "chaos" },
      { id: "poison_dlq", title: "3. Poison Job -> DLQ", description: "A crashing poison job must stop retrying after maxAttempts and land in dlq_jobs.", kind: "chaos" },
      { id: "noisy_tenant", title: "4. Noisy Tenant Flood", description: "Team Whale floods 8 jobs before Team Small submits 2: Team Small must not starve at the tail.", kind: "scale" },
    ],
  },

  {
    id: "08-rate-limiter",
    code: "P02",
    title: "Distributed Rate Limiter",
    axis: "Admission Control & Traffic Shaping",
    invariant: "Atomic token buckets (Redis Lua), local batch leases, explicit fail-open vs. fail-closed",
    difficulty: "Senior / Staff+",
    xpReward: 400,
    prompt:
      "Design a distributed rate limiter for a public API across multiple gateway replicas. Enforce exact quotas under concurrent bursts, survive Redis outages cleanly without 500 crashes, and cut Redis RTTs at scale.",
    scaleNumbers: ["1M checks/sec", "<2ms p99 overhead", "Atomic Lua vs local batch leases"],
    sampleRequests: [
      { label: "Check Quota (1 token)", method: "POST", path: "/v1/check", headers: { "X-API-Key": "key_pro" }, body: { cost: 1 } },
      { label: "Burst Check (3 tokens)", method: "POST", path: "/v1/check", headers: { "X-API-Key": "key_pro" }, body: { cost: 3 } },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "API Callers", note: "X-API-Key", x: 36, y: 180, config: {} },
        {
          id: "gw1",
          type: "gateway",
          label: "Gateway A",
          note: "Naive GET+DECR",
          x: 240,
          y: 120,
          config: { rateLimitEnabled: true, rateLimitMode: "naive_check_act", limitPerWindow: 3, failPolicy: "error" },
        },
        {
          id: "gw2",
          type: "gateway",
          label: "Gateway B",
          note: "Naive GET+DECR",
          x: 240,
          y: 252,
          config: { rateLimitEnabled: true, rateLimitMode: "naive_check_act", limitPerWindow: 3, failPolicy: "error" },
        },
        { id: "cache", type: "cache", label: "Redis Store", note: "Plain KV counter", x: 492, y: 276, config: { mode: "kv_cache" } },
        { id: "api", type: "service", label: "Public API", note: "Backend service", x: 492, y: 120, config: { role: "rate_limit_api" } },
        {
          id: "db",
          type: "database",
          label: "Audit SQLite",
          note: "request_log",
          x: 720,
          y: 120,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE request_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_key TEXT,
  allowed INTEGER,
  remaining INTEGER,
  mode TEXT
);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw1", label: "HTTPS" },
        { id: "e2", from: "cli", to: "gw2", label: "HTTPS" },
        { id: "e3", from: "gw1", to: "cache", label: "GET/DECR" },
        { id: "e4", from: "gw2", to: "cache", label: "GET/DECR" },
        { id: "e5", from: "gw1", to: "api", label: "Forward" },
        { id: "e6", from: "gw2", to: "api", label: "Forward" },
        { id: "e7", from: "api", to: "db", label: "Log" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "API Callers", note: "X-API-Key", x: 36, y: 180, config: {} },
        {
          id: "gw1",
          type: "gateway",
          label: "Gateway A",
          note: "Atomic Lua + Fail-Open",
          x: 240,
          y: 108,
          config: { rateLimitEnabled: true, rateLimitMode: "atomic_token_bucket", limitPerWindow: 3, failPolicy: "fail_open" },
        },
        {
          id: "gw2",
          type: "gateway",
          label: "Gateway B",
          note: "Atomic Lua + Fail-Open",
          x: 240,
          y: 252,
          config: { rateLimitEnabled: true, rateLimitMode: "atomic_token_bucket", limitPerWindow: 3, failPolicy: "fail_open" },
        },
        { id: "cache", type: "cache", label: "Redis Lua Cluster", note: "Atomic EVALSHA", x: 492, y: 276, config: { mode: "redis_lua_limiter" } },
        { id: "api", type: "service", label: "Public API", note: "Backend service", x: 492, y: 108, config: { role: "rate_limit_api" } },
        {
          id: "db",
          type: "database",
          label: "Audit SQLite",
          note: "request_log",
          x: 720,
          y: 108,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE request_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_key TEXT,
  allowed INTEGER,
  remaining INTEGER,
  mode TEXT
);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw1", label: "HTTPS" },
        { id: "e2", from: "cli", to: "gw2", label: "HTTPS" },
        { id: "e3", from: "gw1", to: "cache", label: "EVALSHA Lua" },
        { id: "e4", from: "gw2", to: "cache", label: "EVALSHA Lua" },
        { id: "e5", from: "gw1", to: "api", label: "Forward" },
        { id: "e6", from: "gw2", to: "api", label: "Forward" },
        { id: "e7", from: "api", to: "db", label: "Log" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Enforce Quota -> 429", description: "Allow requests up to limitPerWindow, then reject excess with HTTP 429.", kind: "happy" },
      { id: "race", title: "2. Two-Gateway Race Condition", description: "Gateway A & B concurrently check the final 1 token: atomic Lua must allow exactly 1, never overshoot.", kind: "chaos" },
      { id: "store_down", title: "3. Redis Store Outage", description: "Crash Redis: Gateway must apply explicit fail_open or fail_closed policy instead of 500 error.", kind: "chaos" },
    ],
  },

  {
    id: "10-corpus-search",
    code: "P03",
    title: "Search Over a Large Corpus",
    axis: "Distributed Search & Retrieval",
    invariant: "Inverted index shards, scatter-gather tail latency defense (hedged requests), async NRT indexing",
    difficulty: "Senior / Staff+",
    xpReward: 400,
    prompt:
      "Design a distributed search engine over a large document corpus. Scatter-gather queries across index shards, survive a slow straggler shard inside the 200ms p99 budget via hedged requests, and make new writes searchable cleanly.",
    scaleNumbers: ["1B docs · 50 shards", "p99 < 200ms", "1% slow shard = 40% slow fan-out!"],
    sampleRequests: [
      { label: "Search 'raft consensus'", method: "GET", path: "/v1/search", query: { q: "raft consensus", k: 5 } },
      {
        label: "Index New Doc",
        method: "PUT",
        path: "/v1/documents",
        body: { doc_id: "doc_new", title: "Hedged Requests Tail Latency", body: "Send a hedged secondary request after p95 delay to cut tail latency." },
      },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Search Client", note: "GET /v1/search", x: 36, y: 180, config: {} },
        {
          id: "coord",
          type: "service",
          label: "Search Coordinator",
          note: "No hedging yet",
          x: 240,
          y: 180,
          config: { role: "search_coordinator", hedgedRequestsEnabled: false, hedgeDelayMs: 60, allowPartialResults: false },
        },
        {
          id: "db",
          type: "database",
          label: "Canonical Docs DB",
          note: "documents table",
          x: 492,
          y: 36,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE documents (
  doc_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL
);`,
            seedSql: `INSERT INTO documents VALUES ('doc_1', 'Raft Consensus Leader Election', 'Raft achieves consensus using leader election and majority quorum replication.');
INSERT INTO documents VALUES ('doc_2', 'Consistent Hashing Rings', 'Virtual nodes balance cache shards under bounded load.');`,
          },
        },
        {
          id: "s1",
          type: "worker",
          label: "Shard A (Primary)",
          note: "Inverted index",
          x: 504,
          y: 168,
          config: {
            role: "search_shard",
            shardId: "shard_a",
            seedDocs: [{ doc_id: "doc_1", title: "Raft Consensus Leader Election", body: "Raft achieves consensus using leader election and majority quorum replication." }],
          },
        },
        {
          id: "s2",
          type: "worker",
          label: "Shard B (Primary)",
          note: "Inverted index",
          x: 504,
          y: 288,
          config: {
            role: "search_shard",
            shardId: "shard_b",
            seedDocs: [{ doc_id: "doc_2", title: "Consistent Hashing Rings", body: "Virtual nodes balance cache shards under bounded load." }],
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "coord", label: "HTTP" },
        { id: "e2", from: "coord", to: "db", label: "Docs store" },
        { id: "e3", from: "coord", to: "s1", label: "Scatter A" },
        { id: "e4", from: "coord", to: "s2", label: "Scatter B" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Search Client", note: "GET /v1/search", x: 24, y: 180, config: {} },
        {
          id: "coord",
          type: "service",
          label: "Search Coordinator",
          note: "Hedged + Partial OK",
          x: 216,
          y: 180,
          config: { role: "search_coordinator", hedgedRequestsEnabled: true, hedgeDelayMs: 60, allowPartialResults: true },
        },
        {
          id: "db",
          type: "database",
          label: "Canonical Docs DB",
          note: "documents table",
          x: 444,
          y: 24,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE documents (
  doc_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL
);`,
            seedSql: `INSERT INTO documents VALUES ('doc_1', 'Raft Consensus Leader Election', 'Raft achieves consensus using leader election and majority quorum replication.');
INSERT INTO documents VALUES ('doc_2', 'Consistent Hashing Rings', 'Virtual nodes balance cache shards under bounded load.');`,
          },
        },
        { id: "q", type: "queue", label: "Index Stream", note: "NRT async updates", x: 444, y: 114, config: { mode: "partitioned_log" } },
        {
          id: "s1",
          type: "worker",
          label: "Shard A (Primary)",
          note: "shard_a",
          x: 456,
          y: 216,
          config: {
            role: "search_shard",
            shardId: "shard_a",
            seedDocs: [{ doc_id: "doc_1", title: "Raft Consensus Leader Election", body: "Raft achieves consensus using leader election and majority quorum replication." }],
          },
        },
        {
          id: "s2",
          type: "worker",
          label: "Shard B (Primary)",
          note: "shard_b",
          x: 456,
          y: 318,
          config: {
            role: "search_shard",
            shardId: "shard_b",
            seedDocs: [{ doc_id: "doc_2", title: "Consistent Hashing Rings", body: "Virtual nodes balance cache shards under bounded load." }],
          },
        },
        {
          id: "s2r",
          type: "worker",
          label: "Shard B (Replica)",
          note: "Hedge / Failover",
          x: 708,
          y: 264,
          config: {
            role: "search_shard",
            shardId: "shard_b",
            seedDocs: [{ doc_id: "doc_2", title: "Consistent Hashing Rings", body: "Virtual nodes balance cache shards under bounded load." }],
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "coord", label: "HTTP" },
        { id: "e2", from: "coord", to: "db", label: "Canonical" },
        { id: "e3", from: "coord", to: "q", label: "Async index" },
        { id: "e4", from: "coord", to: "s1", label: "Scatter A" },
        { id: "e5", from: "coord", to: "s2", label: "Scatter B" },
        { id: "e6", from: "coord", to: "s2r", label: "Hedge B" },
        { id: "e7", from: "q", to: "s1", label: "Ingest" },
        { id: "e8", from: "q", to: "s2", label: "Ingest" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Scatter-Gather Search", description: "Search across wired index shards and return ranked hits.", kind: "happy" },
      { id: "slow_shard", title: "2. Straggler Shard Tail Latency", description: "Inject 400ms stall on Shard B: hedged request to Shard B Replica must keep latency < 180ms.", kind: "chaos" },
      { id: "shard_crash", title: "3. Shard Crash Resilience", description: "Kill Shard B: fail over to replica or degrade gracefully instead of 503 outage.", kind: "chaos" },
      { id: "nrt_index", title: "4. Near-Real-Time Indexing", description: "PUT a new document via async Index Queue and immediately find it via GET /v1/search.", kind: "scale" },
    ],
  },

  {
    id: "11-chat-delivery",
    code: "P04",
    title: "Chat & Streaming Delivery",
    axis: "Realtime Push & Gap-Free Sync",
    invariant: "Stateful socket gateways, store-as-truth gap catchup, per-conversation monotonic ordering",
    difficulty: "Senior / Staff+",
    xpReward: 400,
    prompt:
      "Design a real-time chat delivery system. Guarantee zero duplicate messages on flaky client retries, gap-free catchup after offline disconnects, and one strict sequence order for every participant.",
    scaleNumbers: ["10M concurrent WS", "Per-conversation monotonic seq", "Store-as-truth catchup"],
    sampleRequests: [
      {
        label: "Send Chat Message",
        method: "POST",
        path: "/v1/chat/messages",
        body: { conversation_id: "conv_eng", client_msg_id: "cmsg_01", sender: "alice", body: "Ship the schema fix!" },
      },
      { label: "Sync After Seq 0", method: "GET", path: "/v1/chat/sync", query: { conversation_id: "conv_eng", after_seq: 0 } },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Chat Clients", note: "No reconnect sync yet", x: 36, y: 180, config: { gapCatchupOnReconnect: false } },
        { id: "gw", type: "gateway", label: "Socket Gateway", note: "WebSocket edge", x: 240, y: 180, config: { routingStrategy: "sticky_session" } },
        { id: "svc", type: "service", label: "Chat Service", note: "No dedup yet", x: 456, y: 180, config: { role: "chat_server", idempotencyEnabled: false } },
        {
          id: "db",
          type: "database",
          label: "Messages SQLite",
          note: "Store-as-truth",
          x: 696,
          y: 108,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  client_msg_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  body TEXT NOT NULL
);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw", label: "WebSocket" },
        { id: "e2", from: "gw", to: "svc", label: "RPC" },
        { id: "e3", from: "svc", to: "db", label: "Append" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Chat Clients", note: "Gap sync on reconnect", x: 36, y: 180, config: { gapCatchupOnReconnect: true } },
        { id: "gw", type: "gateway", label: "Socket Gateway", note: "Sticky WS fan-out", x: 240, y: 180, config: { routingStrategy: "sticky_session" } },
        { id: "svc", type: "service", label: "Chat Service", note: "Idempotent + Seq", x: 456, y: 180, config: { role: "chat_server", idempotencyEnabled: true } },
        {
          id: "db",
          type: "database",
          label: "Messages SQLite",
          note: "UNIQUE(client_msg_id)",
          x: 696,
          y: 96,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  client_msg_id TEXT UNIQUE NOT NULL,
  sender TEXT NOT NULL,
  body TEXT NOT NULL
);`,
          },
        },
        { id: "pub", type: "cache", label: "Presence & PubSub", note: "Live socket fan-out", x: 696, y: 252, config: { mode: "pubsub_broker" } },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw", label: "WebSocket" },
        { id: "e2", from: "gw", to: "svc", label: "send / sync" },
        { id: "e3", from: "svc", to: "db", label: "Persist seq" },
        { id: "e4", from: "svc", to: "pub", label: "Fan-out" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Persist & Assign Seq", description: "Send a message and persist it with a server-assigned monotonic seq.", kind: "happy" },
      { id: "dedup", title: "2. Flaky Client Retry Dedup", description: "Retry the exact same client_msg_id twice: store and deliver ONCE (0 duplicates).", kind: "chaos" },
      { id: "gap_catchup", title: "3. Offline Reconnect Gap Sync", description: "Client disconnects while 3 messages arrive, then reconnects: must catch up all 3 with 0 gaps.", kind: "chaos" },
      { id: "ordering", title: "4. Strict Per-Conversation Order", description: "Multiple senders post concurrently: server assigns strictly monotonic 1, 2, 3... sequence.", kind: "scale" },
    ],
  },

  {
    id: "12-versioned-pastebin",
    code: "P05",
    title: "Versioned Pastebin & Large-Text Store",
    axis: "Large-Blob Storage & Immutable History",
    invariant: "Inline <=32 KB threshold, upload-first CAS object store, append-only version chain + optimistic CAS",
    difficulty: "Senior / Staff+",
    xpReward: 400,
    prompt:
      "Design a versioned document store for files from 1 KB to 500 KB. Keep large blobs out of SQLite/Postgres using an inline threshold + Content-Addressed Object Store, prevent silent concurrent overwrites with optimistic CAS, and deduplicate reverts.",
    scaleNumbers: ["Inline <= 32 KB", "Large blobs -> S3 CAS", "Append-only immutable history"],
    sampleRequests: [
      {
        label: "Save Small Doc (Inline)",
        method: "POST",
        path: "/v1/docs/versions",
        body: { doc_id: "spec_1", expected_version: 0, commit_message: "Initial draft", content: "Small 1KB note", simulated_bytes: 1024 },
      },
      {
        label: "Save 500 KB Doc (Blob)",
        method: "POST",
        path: "/v1/docs/versions",
        body: { doc_id: "spec_1", commit_message: "Add full RFC", content: "Huge 500KB architectural specification payload...", simulated_bytes: 512000 },
      },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Editor Client", note: "Save / Diff / Revert", x: 36, y: 180, config: {} },
        {
          id: "api",
          type: "service",
          label: "Docs API",
          note: "No CAS or blob split",
          x: 288,
          y: 180,
          config: { role: "pastebin_api", inlineThresholdBytes: 32768, optimisticCasEnabled: false },
        },
        {
          id: "db",
          type: "database",
          label: "Metadata SQLite",
          note: "docs + doc_versions",
          x: 576,
          y: 180,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE docs (
  doc_id TEXT PRIMARY KEY,
  head_version INTEGER NOT NULL,
  title TEXT
);
CREATE TABLE doc_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  storage_mode TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  inline_body TEXT,
  blob_key TEXT,
  blob_sha256 TEXT,
  commit_msg TEXT
);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "POST /v1/docs" },
        { id: "e2", from: "api", to: "db", label: "Write version" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Editor Client", note: "expected_version CAS", x: 36, y: 180, config: {} },
        {
          id: "api",
          type: "service",
          label: "Docs API",
          note: "32KB split + CAS",
          x: 276,
          y: 180,
          config: { role: "pastebin_api", inlineThresholdBytes: 32768, optimisticCasEnabled: true },
        },
        {
          id: "db",
          type: "database",
          label: "Metadata SQLite",
          note: "Pointers + small inline",
          x: 564,
          y: 96,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE docs (
  doc_id TEXT PRIMARY KEY,
  head_version INTEGER NOT NULL,
  title TEXT
);
CREATE TABLE doc_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  storage_mode TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  inline_body TEXT,
  blob_key TEXT,
  blob_sha256 TEXT,
  commit_msg TEXT
);`,
          },
        },
        {
          id: "s3",
          type: "storage",
          label: "CAS Blob Store (S3)",
          note: "SHA-256 content-addressed",
          x: 564,
          y: 252,
          config: { contentAddressed: true, uploadFirstPresigned: true, immutableVersions: true },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "POST /v1/docs" },
        { id: "e2", from: "api", to: "db", label: "Commit meta" },
        { id: "e3", from: "api", to: "s3", label: "Offload >32KB" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Save Small Doc Inline", description: "Save a 1 KB doc: stored inline in SQLite with version=1.", kind: "happy" },
      { id: "offload", title: "2. Offload 500 KB Payload", description: "Save a 500 KB doc: must offload to wired Object Store (storage_mode='blob'), never bloat SQLite.", kind: "scale" },
      { id: "cas", title: "3. Concurrent Save CAS Conflict", description: "Two editors save with expected_version=1: second must receive 409 Conflict instead of silent overwrite.", kind: "chaos" },
      { id: "cas_dedup", title: "4. Content-Addressed Deduplication", description: "Revert to an older large blob: SHA-256 CAS reuses existing blob without duplicating stored bytes.", kind: "scale" },
    ],
  },

  {
    id: "13-live-log-streamer",
    code: "P06",
    title: "Async Runner & Resumable Live Streamer",
    axis: "Decoupled Resumable Live Streaming",
    invariant: "Decoupled worker/socket split, Redis Stream single-cursor Last-Event-ID, active cancel propagation",
    difficulty: "Senior / Staff+",
    xpReward: 400,
    prompt:
      "Design a CI build runner & live SSE log streamer. Decouple long-running execution from browser sockets, recover seamlessly from dropped Wi-Fi with zero lost lines via Redis Streams + Last-Event-ID, and stop compute immediately on cancel.",
    scaleNumbers: ["5s–10m async runs", "0 lost chunks on Wi-Fi drop", "Active cancel stops billing"],
    sampleRequests: [
      { label: "Start Build Run", method: "POST", path: "/v1/runs", body: { target_id: "commit_9f2a", total_chunks: 10 } },
      { label: "Resume SSE Stream", method: "GET", path: "/v1/runs/run_demo/stream", headers: { "Last-Event-ID": "4" }, query: { run_id: "run_demo" } },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Browser SSE", note: "No Last-Event-ID yet", x: 36, y: 180, config: { reconnectWithLastEventId: false } },
        { id: "gw", type: "gateway", label: "Edge Proxy", note: "Stateless proxy", x: 228, y: 180, config: { streamingMode: "proxy" } },
        { id: "api", type: "service", label: "Runs API", note: "POST /v1/runs", x: 432, y: 180, config: { role: "log_api" } },
        {
          id: "db",
          type: "database",
          label: "Runs SQLite",
          note: "runs + run_logs",
          x: 672,
          y: 84,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  status TEXT,
  cancel_requested INTEGER DEFAULT 0,
  total_chunks INTEGER
);
CREATE TABLE run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT,
  seq INTEGER,
  line TEXT
);`,
          },
        },
        { id: "w", type: "worker", label: "Build Worker", note: "Ignores cancel", x: 672, y: 252, config: { role: "log_runner", activeCancelCheck: false } },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw", label: "SSE" },
        { id: "e2", from: "gw", to: "api", label: "HTTP" },
        { id: "e3", from: "api", to: "db", label: "Persist" },
        { id: "e4", from: "api", to: "w", label: "Run job" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Browser SSE", note: "Last-Event-ID resume", x: 24, y: 180, config: { reconnectWithLastEventId: true } },
        { id: "gw", type: "gateway", label: "SSE Gateway", note: "Resumable stream", x: 216, y: 180, config: { streamingMode: "resumable_stream" } },
        { id: "api", type: "service", label: "Runs API", note: "202 Async + Cancel", x: 408, y: 180, config: { role: "log_api" } },
        {
          id: "db",
          type: "database",
          label: "Runs SQLite",
          note: "runs + run_logs",
          x: 648,
          y: 48,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  status TEXT,
  cancel_requested INTEGER DEFAULT 0,
  total_chunks INTEGER
);
CREATE TABLE run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT,
  seq INTEGER,
  line TEXT
);`,
          },
        },
        { id: "stream", type: "cache", label: "Redis Stream", note: "XADD / XREAD cursor", x: 648, y: 180, config: { mode: "redis_stream" } },
        { id: "w", type: "worker", label: "Build Worker", note: "Active cancel poll", x: 648, y: 312, config: { role: "log_runner", activeCancelCheck: true } },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw", label: "SSE + ID" },
        { id: "e2", from: "gw", to: "api", label: "HTTP" },
        { id: "e3", from: "api", to: "db", label: "Run state" },
        { id: "e4", from: "api", to: "stream", label: "XREAD replay" },
        { id: "e5", from: "api", to: "w", label: "Dispatch" },
        { id: "e6", from: "w", to: "stream", label: "XADD logs" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Decoupled 202 Run", description: "Start a run decoupled on a worker and stream all log chunks.", kind: "happy" },
      { id: "wifi_drop", title: "2. Wi-Fi Drop Mid-Stream", description: "Drop browser at chunk 4 while chunks 5–10 emit: Redis Stream + Last-Event-ID must replay all 6 missed chunks.", kind: "chaos" },
      { id: "cancel", title: "3. Active Cancel Propagation", description: "Cancel run at chunk 4: worker must stop immediately instead of burning all 10 chunks.", kind: "chaos" },
    ],
  },
];

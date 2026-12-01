export const LEVELS_07_12 = [
  {
    id: "17-distributed-cache-routing",
    code: "P07",
    title: "Distributed Cache & Affinity Router",
    axis: "Read-Path Cache & Affinity Routing",
    invariant: "Consistent hashing (vnodes + bounded load), singleflight anti-stampede, L1 hot micro-cache",
    difficulty: "Senior / Staff+",
    xpReward: 400,
    prompt:
      "Design a distributed cache & affinity routing layer in front of a slower backing SQLite origin. Stop expiry stampedes with singleflight coalescing, survive a cache shard death with minimal key remap via consistent hashing, and shield ultra-hot keys with an L1 micro-cache.",
    scaleNumbers: ["99% cache hit target", "10x expiry stampede -> 1 origin read", "Consistent hash < 1/N remap"],
    sampleRequests: [
      { label: "GET Hot Key", method: "GET", path: "/v1/kv/prompt_prefix_1" },
      { label: "PUT Update Key", method: "PUT", path: "/v1/kv/prompt_prefix_1", body: { key: "prompt_prefix_1", value: "fresh_v2_payload" } },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Read Clients", note: "GET /v1/kv/:key", x: 24, y: 180, config: {} },
        { id: "gw", type: "gateway", label: "Router", note: "Naive modulo hash", x: 204, y: 180, config: { routingStrategy: "round_robin" } },
        { id: "svc", type: "service", label: "Cache Proxy", note: "No singleflight", x: 396, y: 180, config: { role: "cache_proxy", singleflightEnabled: false, routingStrategy: "round_robin" } },
        { id: "c1", type: "cache", label: "Cache Shard 1", note: "L2 Redis", x: 648, y: 60, config: { mode: "kv_cache", ttlSeconds: 60 } },
        { id: "c2", type: "cache", label: "Cache Shard 2", note: "L2 Redis", x: 648, y: 156, config: { mode: "kv_cache", ttlSeconds: 60 } },
        { id: "c3", type: "cache", label: "Cache Shard 3", note: "L2 Redis", x: 648, y: 252, config: { mode: "kv_cache", ttlSeconds: 60 } },
        {
          id: "db",
          type: "database",
          label: "Origin SQLite",
          note: "kv_origin",
          x: 648,
          y: 348,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE kv_origin (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  version INTEGER DEFAULT 1,
  read_count INTEGER DEFAULT 0
);`,
            seedSql: `INSERT INTO kv_origin VALUES ('prompt_prefix_1', 'cached_kv_tensor_v1', 1, 0);
INSERT INTO kv_origin VALUES ('hotkey_viral', 'breaking_news_blob', 1, 0);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw", label: "GET" },
        { id: "e2", from: "gw", to: "svc", label: "Route" },
        { id: "e3", from: "svc", to: "c1", label: "L2" },
        { id: "e4", from: "svc", to: "c2", label: "L2" },
        { id: "e5", from: "svc", to: "c3", label: "L2" },
        { id: "e6", from: "svc", to: "db", label: "Miss fallback" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Read Clients", note: "GET /v1/kv/:key", x: 24, y: 180, config: {} },
        { id: "gw", type: "gateway", label: "Affinity Router", note: "Consistent Hash + BL", x: 204, y: 180, config: { routingStrategy: "consistent_hash_bounded" } },
        { id: "svc", type: "service", label: "Cache Proxy", note: "Singleflight ON", x: 396, y: 180, config: { role: "cache_proxy", singleflightEnabled: true, routingStrategy: "consistent_hash_bounded" } },
        { id: "l1", type: "cache", label: "L1 Micro-Cache", note: "Hot key shield (5s)", x: 396, y: 312, config: { mode: "l1_microcache", ttlSeconds: 5 } },
        { id: "c1", type: "cache", label: "Cache Shard 1", note: "Vnodes ring", x: 660, y: 48, config: { mode: "kv_cache", ttlSeconds: 60 } },
        { id: "c2", type: "cache", label: "Cache Shard 2", note: "Vnodes ring", x: 660, y: 144, config: { mode: "kv_cache", ttlSeconds: 60 } },
        { id: "c3", type: "cache", label: "Cache Shard 3", note: "Vnodes ring", x: 660, y: 240, config: { mode: "kv_cache", ttlSeconds: 60 } },
        {
          id: "db",
          type: "database",
          label: "Origin SQLite",
          note: "kv_origin",
          x: 660,
          y: 336,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE kv_origin (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  version INTEGER DEFAULT 1,
  read_count INTEGER DEFAULT 0
);`,
            seedSql: `INSERT INTO kv_origin VALUES ('prompt_prefix_1', 'cached_kv_tensor_v1', 1, 0);
INSERT INTO kv_origin VALUES ('hotkey_viral', 'breaking_news_blob', 1, 0);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw", label: "GET" },
        { id: "e2", from: "gw", to: "svc", label: "Hash ring" },
        { id: "e3", from: "svc", to: "l1", label: "L1 hot" },
        { id: "e4", from: "svc", to: "c1", label: "L2" },
        { id: "e5", from: "svc", to: "c2", label: "L2" },
        { id: "e6", from: "svc", to: "c3", label: "L2" },
        { id: "e7", from: "svc", to: "db", label: "Singleflight" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Cache-Aside Populate & Hit", description: "First GET misses to Origin SQLite, second GET hits Cache.", kind: "happy" },
      { id: "stampede", title: "2. Expiry Stampede (10x Concurrent)", description: "10 concurrent requests hit an expired hot key: singleflight must coalesce them into 1 origin read!", kind: "chaos" },
      { id: "shard_death", title: "3. Cache Shard Crash (Consistent Hash)", description: "Kill Shard 3 after warming 12 keys: consistent hashing must retain >= 50% of keys on surviving shards.", kind: "chaos" },
      { id: "hotkey_l1", title: "4. Viral Hot-Key Shield (L1)", description: "Hammer one hot key repeatedly: L1 micro-cache serves HIT_L1 without hammering L2 shards.", kind: "scale" },
    ],
  },

  {
    id: "18-contention-reservations",
    code: "P08",
    title: "High-Contention Reservations & Locks",
    axis: "Hot-Row Contention & Distributed Locks",
    invariant: "Waiting rooms, atomic TTL holds + duplicate-safe confirm, monotonic fencing tokens against paused holders",
    difficulty: "Staff+",
    xpReward: 450,
    prompt:
      "Design a flash-sale reservation service where thousands race for one scarce seat. Never double-allocate, shed 100x spikes at the edge with a waiting room, deduplicate payment confirmations, and fence out GC-paused zombie lock holders.",
    scaleNumbers: ["100x flash spikes", "0 double allocations", "Monotonic fencing tokens"],
    sampleRequests: [
      { label: "Hold Seat A12", method: "POST", path: "/v1/holds", headers: { "Idempotency-Key": "order_u42" }, body: { item_id: "seat_A12", owner_id: "user_42" } },
      { label: "Confirm Hold", method: "POST", path: "/v1/holds/hold_1/confirm", body: { hold_id: "hold_1" } },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Buyers", note: "Flash-sale swarm", x: 36, y: 180, config: { sendIdempotencyKey: true } },
        { id: "gw", type: "gateway", label: "Edge Gateway", note: "No waiting room", x: 240, y: 180, config: { waitingRoomEnabled: false, waitingRoomCapacity: 4 } },
        {
          id: "api",
          type: "service",
          label: "Reservation API",
          note: "No fencing / idempotency",
          x: 456,
          y: 180,
          config: { role: "reservation_api", idempotencyEnabled: false, fencingTokensEnabled: false },
        },
        {
          id: "db",
          type: "database",
          label: "Inventory SQLite",
          note: "inventory + holds",
          x: 696,
          y: 180,
          config: {
            role: "primary",
            fencingEnforced: false,
            schemaSql: `CREATE TABLE inventory (
  item_id TEXT PRIMARY KEY,
  status TEXT DEFAULT 'AVAILABLE',
  owner_id TEXT,
  hold_id TEXT,
  fencing_token INTEGER DEFAULT 0
);
CREATE TABLE holds (
  hold_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  fencing_token INTEGER DEFAULT 0,
  status TEXT DEFAULT 'HELD',
  idempotency_key TEXT,
  confirm_count INTEGER DEFAULT 0
);`,
            seedSql: `INSERT INTO inventory (item_id, status, fencing_token) VALUES ('seat_A12', 'AVAILABLE', 0);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw", label: "HTTPS" },
        { id: "e2", from: "gw", to: "api", label: "Hold / Confirm" },
        { id: "e3", from: "api", to: "db", label: "SQL" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Buyers", note: "Idempotency-Key", x: 36, y: 180, config: { sendIdempotencyKey: true } },
        { id: "gw", type: "gateway", label: "Waiting Room GW", note: "Virtual queue cap=4", x: 240, y: 180, config: { waitingRoomEnabled: true, waitingRoomCapacity: 4 } },
        {
          id: "api",
          type: "service",
          label: "Reservation API",
          note: "Idempotent + Fencing",
          x: 456,
          y: 180,
          config: { role: "reservation_api", idempotencyEnabled: true, fencingTokensEnabled: true },
        },
        {
          id: "db",
          type: "database",
          label: "Inventory SQLite",
          note: "Enforces fencing_token",
          x: 696,
          y: 180,
          config: {
            role: "primary",
            fencingEnforced: true,
            schemaSql: `CREATE TABLE inventory (
  item_id TEXT PRIMARY KEY,
  status TEXT DEFAULT 'AVAILABLE',
  owner_id TEXT,
  hold_id TEXT,
  fencing_token INTEGER DEFAULT 0
);
CREATE TABLE holds (
  hold_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  fencing_token INTEGER DEFAULT 0,
  status TEXT DEFAULT 'HELD',
  idempotency_key TEXT UNIQUE,
  confirm_count INTEGER DEFAULT 0
);`,
            seedSql: `INSERT INTO inventory (item_id, status, fencing_token) VALUES ('seat_A12', 'AVAILABLE', 0);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw", label: "Waiting room" },
        { id: "e2", from: "gw", to: "api", label: "Admitted" },
        { id: "e3", from: "api", to: "db", label: "Atomic + Fence" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Hold & Confirm Seat", description: "Acquire a TTL hold on seat_A12 and confirm it in SQLite.", kind: "happy" },
      { id: "flash_sale", title: "2. Flash Sale (10 Buyers, 1 Seat)", description: "10 buyers hit seat_A12 at once: exactly 1 succeeds and waiting room sheds excess at the edge!", kind: "scale" },
      { id: "dup_confirm", title: "3. Duplicate Confirm Webhook", description: "Confirm webhook fires twice: must return idempotent 200 with confirm_count = 1.", kind: "chaos" },
      { id: "zombie_fence", title: "4. GC-Paused Zombie Holder", description: "Holder A pauses past TTL, Holder B acquires token 2, Holder A wakes up with token 1: SQLite must reject 409!", kind: "chaos" },
    ],
  },

  {
    id: "19-metering-metrics-pipeline",
    code: "P09",
    title: "Usage Metering & Exact Billing Pipeline",
    axis: "High-Write Metering & Exact Billing",
    invariant: "Partitioned ingestion log, deterministic event_id dedup, revisable rollups vs. immutable sealed invoices",
    difficulty: "Staff+",
    xpReward: 400,
    prompt:
      "Design a usage metering and billing pipeline for API token spend. Guarantee exact billing even when upstream services retry batches 3x, isolate whale tenants, and never mutate a sealed monthly invoice when late events arrive.",
    scaleNumbers: ["500k events/sec", "0 double-billing on retry", "Sealed invoices immutable"],
    sampleRequests: [
      {
        label: "Emit Usage Event",
        method: "POST",
        path: "/v1/usage",
        body: { event_id: "usage:req_101:v1", org_id: "org_acme", tokens: 2500, cost_cents: 12 },
      },
      { label: "Seal Monthly Invoice", method: "POST", path: "/v1/invoices/seal", body: { org_id: "org_acme" } },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Inference Fleet", note: "Emits usage events", x: 36, y: 180, config: {} },
        {
          id: "api",
          type: "service",
          label: "Metering Ingest",
          note: "No dedup · mutates invoice",
          x: 264,
          y: 180,
          config: { role: "metering_api", idempotencyEnabled: false, immutableInvoiceLedger: false },
        },
        {
          id: "db",
          type: "database",
          label: "Billing SQLite",
          note: "raw + rollups + ledger",
          x: 564,
          y: 180,
          config: {
            role: "primary",
            uniqueDedupIndex: false,
            schemaSql: `CREATE TABLE raw_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  cost_cents INTEGER NOT NULL
);
CREATE TABLE dashboard_rollups (
  org_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  total_tokens INTEGER DEFAULT 0,
  total_cost_cents INTEGER DEFAULT 0,
  PRIMARY KEY (org_id, bucket)
);
CREATE TABLE invoice_ledger (
  invoice_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  total_cost_cents INTEGER NOT NULL,
  sealed INTEGER DEFAULT 0,
  adjustment_cents INTEGER DEFAULT 0
);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "POST /v1/usage" },
        { id: "e2", from: "api", to: "db", label: "Write raw & rollup" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Inference Fleet", note: "Deterministic event_id", x: 24, y: 180, config: {} },
        {
          id: "api",
          type: "service",
          label: "Metering Ingest",
          note: "Dedup + Immutable Ledger",
          x: 240,
          y: 180,
          config: { role: "metering_api", idempotencyEnabled: true, immutableInvoiceLedger: true },
        },
        { id: "q", type: "queue", label: "Partitioned Log", note: "Kafka by org_id", x: 468, y: 264, config: { mode: "partitioned_log", dedupWindowEnabled: true } },
        {
          id: "db",
          type: "database",
          label: "Billing SQLite",
          note: "UNIQUE(event_id) + Ledger",
          x: 696,
          y: 144,
          config: {
            role: "primary",
            uniqueDedupIndex: true,
            schemaSql: `CREATE TABLE raw_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  cost_cents INTEGER NOT NULL
);
CREATE TABLE dashboard_rollups (
  org_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  total_tokens INTEGER DEFAULT 0,
  total_cost_cents INTEGER DEFAULT 0,
  PRIMARY KEY (org_id, bucket)
);
CREATE TABLE invoice_ledger (
  invoice_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  total_cost_cents INTEGER NOT NULL,
  sealed INTEGER DEFAULT 0,
  adjustment_cents INTEGER DEFAULT 0
);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "UsageEvent" },
        { id: "e2", from: "api", to: "q", label: "Partitioned log" },
        { id: "e3", from: "api", to: "db", label: "Dedup + Rollup" },
        { id: "e4", from: "q", to: "db", label: "Batch flush" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Ingest & Rollup Usage", description: "Emit usage events and verify dashboard_rollups updates accurately.", kind: "happy" },
      { id: "dup_storm", title: "2. 3x Retry Storm (Exact Billing)", description: "Deliver the exact same 3 events 3 times: deterministic event_id dedup must bill each exactly ONCE!", kind: "chaos" },
      { id: "sealed_late", title: "3. Late Event After Invoice Seal", description: "Seal the monthly invoice, then ingest a late event: sealed total_cost_cents must stay immutable while adjustment_cents records the delta!", kind: "chaos" },
    ],
  },

  {
    id: "20-multi-tenant-authz",
    code: "P10",
    title: "Multi-Tenant AuthZ & Instant Revocation",
    axis: "Fine-Grained AuthZ & Instant Revocation",
    invariant: "Zanzibar-lite tuples, synced revision watermarks (Zookies), zero-reindex search ACLs, fail-closed",
    difficulty: "Staff+",
    xpReward: 450,
    prompt:
      "Design an enterprise authorization service with inherited team permissions. When Alice is removed from team:eng, her access to doc:secret must be revoked IMMEDIATELY across API checks and search — never stale-allowed from cache, and always fail-closed on outage.",
    scaleNumbers: ["<10ms p99 check", "0 stale-allows post-revoke", "Fail-closed always"],
    sampleRequests: [
      { label: "Check Alice -> doc:secret", method: "POST", path: "/v1/authz/check", body: { subject: "user:alice", object: "doc:secret" } },
      { label: "Revoke Alice from team:eng", method: "POST", path: "/v1/authz/revoke", body: { object: "team:eng", relation: "member", subject: "user:alice" } },
      { label: "Search Docs as Alice", method: "POST", path: "/v1/authz/search", body: { subject: "user:alice" } },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Workspace App", note: "No Zookie token yet", x: 36, y: 180, config: { passMinRevisionZookie: false } },
        {
          id: "api",
          type: "service",
          label: "AuthZ API",
          note: "Cached without watermark",
          x: 276,
          y: 180,
          config: { role: "authz_api", authzEnforcement: "cached_no_watermark", authzFailClosed: false },
        },
        { id: "cache", type: "cache", label: "Decision Cache", note: "Stale TTL cache", x: 540, y: 84, config: { mode: "kv_cache" } },
        {
          id: "az",
          type: "authz",
          label: "Tuple Store SQLite",
          note: "Zanzibar-lite tuples",
          x: 540,
          y: 252,
          config: {
            watermarkEnabled: false,
            zeroReindexAcl: false,
            schemaSql: `CREATE TABLE authz_tuples (
  object TEXT NOT NULL,
  relation TEXT NOT NULL,
  subject TEXT NOT NULL
);
CREATE TABLE documents (
  doc_id TEXT PRIMARY KEY,
  container_id TEXT NOT NULL,
  title TEXT NOT NULL
);`,
            seedSql: `INSERT INTO authz_tuples VALUES ('team:eng', 'member', 'user:alice');
INSERT INTO authz_tuples VALUES ('folder:roadmap', 'viewer', 'team:eng');
INSERT INTO authz_tuples VALUES ('doc:secret', 'parent', 'folder:roadmap');
INSERT INTO authz_tuples VALUES ('doc:public', 'viewer', 'user:alice');
INSERT INTO documents VALUES ('doc:secret', 'folder:roadmap', 'Q4 Confidential Architecture');
INSERT INTO documents VALUES ('doc:public', 'doc:public', 'Public Engineering Handbook');`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "Check / Search" },
        { id: "e2", from: "api", to: "cache", label: "Cache lookup" },
        { id: "e3", from: "api", to: "az", label: "Graph eval" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Workspace App", note: "Passes Zookie min_rev", x: 36, y: 180, config: { passMinRevisionZookie: true } },
        {
          id: "api",
          type: "service",
          label: "AuthZ API",
          note: "Zookie + Fail-Closed",
          x: 276,
          y: 180,
          config: { role: "authz_api", authzEnforcement: "zookie_watermark", authzFailClosed: true },
        },
        { id: "cache", type: "cache", label: "Watermark Cache", note: "Rev-checked cache", x: 540, y: 84, config: { mode: "kv_cache" } },
        {
          id: "az",
          type: "authz",
          label: "Zanzibar SQLite",
          note: "Watermark + Pre-filter",
          x: 540,
          y: 252,
          config: {
            watermarkEnabled: true,
            zeroReindexAcl: true,
            schemaSql: `CREATE TABLE authz_tuples (
  object TEXT NOT NULL,
  relation TEXT NOT NULL,
  subject TEXT NOT NULL
);
CREATE TABLE documents (
  doc_id TEXT PRIMARY KEY,
  container_id TEXT NOT NULL,
  title TEXT NOT NULL
);`,
            seedSql: `INSERT INTO authz_tuples VALUES ('team:eng', 'member', 'user:alice');
INSERT INTO authz_tuples VALUES ('folder:roadmap', 'viewer', 'team:eng');
INSERT INTO authz_tuples VALUES ('doc:secret', 'parent', 'folder:roadmap');
INSERT INTO authz_tuples VALUES ('doc:public', 'viewer', 'user:alice');
INSERT INTO documents VALUES ('doc:secret', 'folder:roadmap', 'Q4 Confidential Architecture');
INSERT INTO documents VALUES ('doc:public', 'doc:public', 'Public Engineering Handbook');`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "Check + Zookie" },
        { id: "e2", from: "api", to: "cache", label: "Rev >= min_rev" },
        { id: "e3", from: "api", to: "az", label: "Graph + Pre-ACL" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Inherited Graph Check", description: "Resolve user:alice -> team:eng -> folder:roadmap -> doc:secret = allowed.", kind: "happy" },
      { id: "revoke_zookie", title: "2. Instant Revocation (No Stale Cache)", description: "Warm cache, revoke Alice from team:eng, immediately check doc:secret: Zookie watermark must deny!", kind: "chaos" },
      { id: "search_acl", title: "3. Zero-Reindex Search ACL", description: "After revocation, Alice searches documents: doc:secret must be filtered out immediately!", kind: "scale" },
      { id: "fail_closed", title: "4. Policy Store Crash (Fail-Closed)", description: "Crash Tuple Store: AuthZ must fail CLOSED (403), never leak allowed=true!", kind: "chaos" },
    ],
  },

  {
    id: "21-durable-workflows",
    code: "P11",
    title: "Durable Workflows & Side-Effect Safety",
    axis: "Crash-Safe Orchestration & Sagas",
    invariant: "Append-only step history, wf:seq idempotency keys across crash-after-side-effect, Saga compensations",
    difficulty: "Staff+",
    xpReward: 450,
    prompt:
      "Design a durable checkout workflow engine (reserve -> charge_card -> ship). Survive a worker crash right AFTER calling external charge_card (before checkpointing) with zero double-charges, resume from checkpoints, and run Saga compensations if shipping fails.",
    scaleNumbers: ["Seconds to 30-day runs", "0 double external charges", "Reverse-order Saga rollback"],
    sampleRequests: [
      { label: "Run Checkout Workflow", method: "POST", path: "/v1/workflows", body: { workflow_id: "wf_order_42", input: { amount_cents: 4900 } } },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Checkout App", note: "POST /v1/workflows", x: 36, y: 180, config: {} },
        { id: "api", type: "service", label: "Workflow Engine", note: "No Saga rollback", x: 240, y: 180, config: { role: "workflow_api", sagaCompensationEnabled: false } },
        {
          id: "db",
          type: "database",
          label: "History SQLite",
          note: "workflows + history",
          x: 492,
          y: 60,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE workflows (
  wf_id TEXT PRIMARY KEY,
  status TEXT,
  current_step INTEGER,
  input_json TEXT
);
CREATE TABLE workflow_history (
  wf_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  step_name TEXT NOT NULL,
  idempotency_key TEXT,
  status TEXT,
  compensation TEXT,
  PRIMARY KEY (wf_id, seq)
);`,
          },
        },
        {
          id: "w",
          type: "worker",
          label: "Workflow Worker",
          note: "No checkpoint / idem key",
          x: 492,
          y: 252,
          config: { role: "workflow_worker", stepCheckpointEnabled: false, externalIdempotencyEnabled: false },
        },
        {
          id: "ext",
          type: "worker",
          label: "Stripe Payment API",
          note: "External side-effect",
          x: 732,
          y: 252,
          config: { role: "side_effect_external", externalIdempotencyEnabled: false },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "Start WF" },
        { id: "e2", from: "api", to: "db", label: "History" },
        { id: "e3", from: "api", to: "w", label: "Execute" },
        { id: "e4", from: "w", to: "ext", label: "charge_card" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Checkout App", note: "POST /v1/workflows", x: 36, y: 180, config: {} },
        { id: "api", type: "service", label: "Workflow Engine", note: "Durable + Saga ON", x: 240, y: 180, config: { role: "workflow_api", sagaCompensationEnabled: true } },
        {
          id: "db",
          type: "database",
          label: "History SQLite",
          note: "Append-only step ledger",
          x: 492,
          y: 60,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE workflows (
  wf_id TEXT PRIMARY KEY,
  status TEXT,
  current_step INTEGER,
  input_json TEXT
);
CREATE TABLE workflow_history (
  wf_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  step_name TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  status TEXT,
  compensation TEXT,
  PRIMARY KEY (wf_id, seq)
);`,
          },
        },
        {
          id: "w",
          type: "worker",
          label: "Workflow Worker",
          note: "Replay + wf:seq key",
          x: 492,
          y: 252,
          config: { role: "workflow_worker", stepCheckpointEnabled: true, externalIdempotencyEnabled: true },
        },
        {
          id: "ext",
          type: "worker",
          label: "Stripe Payment API",
          note: "Idempotent key ledger",
          x: 732,
          y: 252,
          config: { role: "side_effect_external", externalIdempotencyEnabled: true },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "api", label: "Start WF" },
        { id: "e2", from: "api", to: "db", label: "Checkpoint" },
        { id: "e3", from: "api", to: "w", label: "Replay/Step" },
        { id: "e4", from: "w", to: "ext", label: "wf:seq key" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Complete 3-Step Workflow", description: "Execute reserve -> charge_card -> ship and persist durable history in SQLite.", kind: "happy" },
      { id: "crash_side_effect", title: "2. Crash-After-Side-Effect Window", description: "Worker crashes right after charge_card before checkpointing: retry must charge card ONCE (0 double-charge)!", kind: "chaos" },
      { id: "saga_rollback", title: "3. Crash-Proof Saga Compensation", description: "Step 3 (ship_order) fails permanently: engine must run refund_card -> release_inventory in reverse order!", kind: "chaos" },
    ],
  },

  {
    id: "22-replicated-kv-store",
    code: "P12",
    title: "Replicated KV Store & Leader Failover",
    axis: "Replicated Storage & Leader Failover",
    invariant: "Majority quorum writes, term fencing against split-brain leaders, linearizable ReadIndex vs. stale followers",
    difficulty: "Staff+",
    xpReward: 450,
    prompt:
      "Open the 'primary database' black box! Wire a Primary + 2 SQLite Replicas. Ensure acknowledged writes survive sudden Primary death via majority quorum, fence out partitioned old leaders by Raft term, and prevent stale reads on lagging followers.",
    scaleNumbers: ["3-node Raft quorum (W=2)", "0 lost acked writes on failover", "Term fencing prevents split-brain"],
    sampleRequests: [
      { label: "PUT /v1/kv/config", method: "PUT", path: "/v1/kv/config", body: { key: "config", value: "v1_release" } },
      { label: "GET /v1/kv/config (Strong)", method: "GET", path: "/v1/kv/config", query: { mode: "strong" } },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "App Clients", note: "Follower reads", x: 36, y: 180, config: { readMode: "follower" } },
        {
          id: "coord",
          type: "service",
          label: "KV Coordinator",
          note: "Async repl · no term fence",
          x: 252,
          y: 180,
          config: { role: "kv_coordinator", quorumWrite: false, termFencingEnabled: false },
        },
        {
          id: "p1",
          type: "database",
          label: "Primary SQLite",
          note: "Term 1 · Async",
          x: 504,
          y: 60,
          config: {
            role: "primary",
            term: 1,
            schemaSql: `CREATE TABLE kv_data (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  version INTEGER NOT NULL,
  term INTEGER NOT NULL
);`,
          },
        },
        {
          id: "r1",
          type: "database",
          label: "Replica 1 SQLite",
          note: "Async follower",
          x: 504,
          y: 192,
          config: {
            role: "replica",
            term: 1,
            syncReplication: false,
            replicationLagMs: 250,
            schemaSql: `CREATE TABLE kv_data (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  version INTEGER NOT NULL,
  term INTEGER NOT NULL
);`,
          },
        },
        {
          id: "r2",
          type: "database",
          label: "Replica 2 SQLite",
          note: "Async follower",
          x: 504,
          y: 324,
          config: {
            role: "replica",
            term: 1,
            syncReplication: false,
            replicationLagMs: 350,
            schemaSql: `CREATE TABLE kv_data (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  version INTEGER NOT NULL,
  term INTEGER NOT NULL
);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "coord", label: "PUT / GET" },
        { id: "e2", from: "coord", to: "p1", label: "Write leader" },
        { id: "e3", from: "p1", to: "r1", label: "Async repl" },
        { id: "e4", from: "p1", to: "r2", label: "Async repl" },
      ],
    },
    solutionGraph: {
      nodes: [
        { id: "cli", type: "client", label: "App Clients", note: "Strong ReadIndex", x: 36, y: 180, config: { readMode: "strong" } },
        {
          id: "coord",
          type: "service",
          label: "KV Coordinator",
          note: "Quorum W=2 + Term Fence",
          x: 252,
          y: 180,
          config: { role: "kv_coordinator", quorumWrite: true, termFencingEnabled: true },
        },
        {
          id: "p1",
          type: "database",
          label: "Primary SQLite",
          note: "Leader (Term 1)",
          x: 504,
          y: 60,
          config: {
            role: "primary",
            term: 1,
            schemaSql: `CREATE TABLE kv_data (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  version INTEGER NOT NULL,
  term INTEGER NOT NULL
);`,
          },
        },
        {
          id: "r1",
          type: "database",
          label: "Replica 1 SQLite",
          note: "Sync Quorum",
          x: 504,
          y: 192,
          config: {
            role: "replica",
            term: 1,
            syncReplication: true,
            replicationLagMs: 0,
            schemaSql: `CREATE TABLE kv_data (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  version INTEGER NOT NULL,
  term INTEGER NOT NULL
);`,
          },
        },
        {
          id: "r2",
          type: "database",
          label: "Replica 2 SQLite",
          note: "Sync Quorum",
          x: 504,
          y: 324,
          config: {
            role: "replica",
            term: 1,
            syncReplication: true,
            replicationLagMs: 0,
            schemaSql: `CREATE TABLE kv_data (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  version INTEGER NOT NULL,
  term INTEGER NOT NULL
);`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "coord", label: "PUT / GET" },
        { id: "e2", from: "coord", to: "p1", label: "Quorum write" },
        { id: "e3", from: "p1", to: "r1", label: "Sync Raft" },
        { id: "e4", from: "p1", to: "r2", label: "Sync Raft" },
      ],
    },
    challenges: [
      { id: "happy", title: "1. Write & Read KV Pair", description: "PUT a key into Primary SQLite and read it back.", kind: "happy" },
      { id: "primary_death", title: "2. Primary Death After Ack", description: "Acknowledge a write, immediately kill Primary: promoted Replica must still have the committed value!", kind: "chaos" },
      { id: "split_brain", title: "3. Split-Brain Old Leader Fencing", description: "After failover to Term 2, partitioned old Primary (Term 1) tries to write: must be rejected with 409!", kind: "chaos" },
      { id: "stale_read", title: "4. No Stale Follower Read", description: "Read immediately after write while Replica 2 lags: strong ReadIndex must return the latest version!", kind: "chaos" },
    ],
  },

  {
    id: "sandbox",
    code: "FREE",
    title: "Freebuild Live SQLite Sandbox",
    axis: "Custom Schema & REST Playground",
    invariant: "Edit any SQLite CREATE TABLE schema, wire Client -> REST -> Cache -> SQLite, fire live requests & inject faults",
    difficulty: "Sandbox",
    xpReward: 100,
    prompt:
      "Build any toy architecture from scratch! Edit the SQLite schema to create your own tables (orders, notes, users, anything), wire a Client -> API Gateway -> REST Service -> SQLite DB (and optional Redis Cache), fire live POST/GET requests, and watch your schema rows mutate in real time.",
    scaleNumbers: ["Real node:sqlite DB", "Auto-REST from your schema", "Inject crashes & latency"],
    sampleRequests: [
      { label: "POST /v1/notes", method: "POST", path: "/v1/notes", body: { author: "dan", title: "Live Schema Flow", body: "Created via real REST -> SQLite!" } },
      { label: "GET /v1/notes", method: "GET", path: "/v1/notes" },
    ],
    starterGraph: {
      nodes: [
        { id: "cli", type: "client", label: "Web Client", note: "POST & GET /v1/notes", x: 36, y: 180, config: {} },
        { id: "gw", type: "gateway", label: "API Gateway", note: "Rate Limit + Auth", x: 240, y: 180, config: { rateLimitEnabled: false, limitPerWindow: 20 } },
        { id: "api", type: "service", label: "Notes REST API", note: "Auto-maps SQLite tables", x: 456, y: 180, config: { role: "generic_rest" } },
        { id: "cache", type: "cache", label: "Redis Cache", note: "Read-through cache", x: 696, y: 84, config: { mode: "kv_cache", ttlSeconds: 30 } },
        {
          id: "db",
          type: "database",
          label: "App SQLite DB",
          note: "Edit schema freely!",
          x: 696,
          y: 252,
          config: {
            role: "primary",
            schemaSql: `CREATE TABLE notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL
);`,
            seedSql: `INSERT INTO notes (author, title, body) VALUES ('system', 'Welcome to Know CAP', 'Edit this SQLite schema or fire a POST /v1/notes request to watch data flow!');`,
          },
        },
      ],
      edges: [
        { id: "e1", from: "cli", to: "gw", label: "HTTPS" },
        { id: "e2", from: "gw", to: "api", label: "REST" },
        { id: "e3", from: "api", to: "cache", label: "Cache-aside" },
        { id: "e4", from: "api", to: "db", label: "SQL" },
      ],
    },
    solutionGraph: null,
    challenges: [
      { id: "happy", title: "1. Write & Read Through Your Schema", description: "Fire POST /v1/notes then GET /v1/notes through your wired topology and verify the row exists in SQLite.", kind: "happy" },
    ],
  },
];

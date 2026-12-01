// Basis Vector Backpack: six reusable, pre-wired architecture pattern stamps.
//
// A stamp is the load-bearing sub-architecture of one Basis Vector (the part that makes its chaos
// challenges pass), small enough to compose: `LLM Chat API = Rate Limiter + Cache + Resumable
// Stream`. The data + unlock rules are pure (shared with the tests); only `renderBackpack` touches the DOM.
import { esc } from "./util.js";
import { icon } from "./icons.js";

const KV_SCHEMA = `CREATE TABLE kv_data (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  version INTEGER NOT NULL,
  term INTEGER NOT NULL
);`;

/**
 * `nodes[].ref` names the node of the vector's reference design a part mirrors: when the level list
 * is available its schema / seed are overlaid, so a stamped database runs the vector's real tables.
 * Listed in ascending vector order.
 */
export const STAMPS = [
  {
    id: "b01-fair-queue-workers",
    code: "B01",
    levelId: "07-job-scheduler",
    title: "Fair Queue + 2 Workers",
    parts: "Fair tenant queue + 2 heartbeat workers",
    nodes: [
      { key: "q", ref: "q", type: "queue", label: "Fair Tenant Queue", note: "Leases · DLQ · fair", dx: 0, dy: 72, config: { mode: "fair_tenant_queue", leaseTimeoutMs: 2500, maxAttempts: 3, dlqEnabled: true } },
      { key: "w1", ref: "w1", type: "worker", label: "Worker 1", note: "Heartbeats", dx: 264, dy: 0, config: { role: "job_worker", heartbeatEnabled: true } },
      { key: "w2", ref: "w2", type: "worker", label: "Worker 2", note: "Heartbeats", dx: 264, dy: 144, config: { role: "job_worker", heartbeatEnabled: true } },
    ],
    edges: [
      { from: "q", to: "w1", label: "Lease + HB" },
      { from: "q", to: "w2", label: "Lease + HB" },
    ],
  },
  {
    id: "b02-atomic-rate-limiter",
    code: "B02",
    levelId: "08-rate-limiter",
    title: "Atomic Rate Limiter",
    parts: "Gateway · atomic Lua + Redis Lua cache",
    nodes: [
      { key: "gw", ref: "gw1", type: "gateway", label: "Limiter Gateway", note: "Atomic token bucket", dx: 0, dy: 0, config: { rateLimitEnabled: true, rateLimitMode: "atomic_token_bucket", limitPerWindow: 3, failPolicy: "fail_open" } },
      { key: "lua", ref: "cache", type: "cache", label: "Redis Lua Limiter", note: "EVALSHA · one script", dx: 276, dy: 0, config: { mode: "redis_lua_limiter" } },
    ],
    edges: [{ from: "gw", to: "lua", label: "EVALSHA Lua" }],
  },
  {
    id: "b05-cas-blob-offload",
    code: "B05",
    levelId: "12-versioned-pastebin",
    title: "CAS Blob Offload",
    parts: "Docs API · 32KB threshold + SHA-256 store",
    nodes: [
      { key: "api", ref: "api", type: "service", label: "Docs API", note: "Inline ≤ 32KB", dx: 0, dy: 0, config: { role: "pastebin_api", inlineThresholdBytes: 32768, optimisticCasEnabled: true } },
      { key: "s3", ref: "s3", type: "storage", label: "CAS Blob Store", note: "SHA-256 blobs", dx: 288, dy: 0, config: { contentAddressed: true, uploadFirstPresigned: true, immutableVersions: true } },
    ],
    edges: [{ from: "api", to: "s3", label: "Offload >32KB" }],
  },
  {
    id: "b06-resumable-stream",
    code: "B06",
    levelId: "13-live-log-streamer",
    title: "Resumable Stream",
    parts: "Redis Stream + cancel-aware build worker",
    nodes: [
      { key: "w", ref: "w", type: "worker", label: "Build Worker", note: "Cancel-aware", dx: 0, dy: 0, config: { role: "log_runner", activeCancelCheck: true } },
      { key: "stream", ref: "stream", type: "cache", label: "Redis Stream", note: "Replay by event id", dx: 264, dy: 0, config: { mode: "redis_stream" } },
    ],
    edges: [{ from: "w", to: "stream", label: "XADD logs" }],
  },
  {
    id: "b07-singleflight-l1",
    code: "B07",
    levelId: "17-distributed-cache-routing",
    title: "Singleflight + L1 Shield",
    parts: "Cache proxy + L1 micro-cache + L2 shard",
    nodes: [
      { key: "svc", ref: "svc", type: "service", label: "Cache Proxy", note: "Singleflight", dx: 0, dy: 72, config: { role: "cache_proxy", singleflightEnabled: true, routingStrategy: "consistent_hash_bounded" } },
      { key: "l1", ref: "l1", type: "cache", label: "L1 Micro-Cache", note: "5s hot tier", dx: 264, dy: 0, config: { mode: "l1_microcache", ttlSeconds: 5 } },
      { key: "l2", ref: "c1", type: "cache", label: "L2 Cache Shard", note: "KV · 60s TTL", dx: 264, dy: 144, config: { mode: "kv_cache", ttlSeconds: 60 } },
    ],
    edges: [
      { from: "svc", to: "l1", label: "L1 hot" },
      { from: "svc", to: "l2", label: "L2" },
    ],
  },
  {
    id: "b12-quorum-replicated-db",
    code: "B12",
    levelId: "22-replicated-kv-store",
    title: "Quorum Replicated DB",
    parts: "Primary SQLite + 2 sync quorum replicas",
    nodes: [
      { key: "p1", ref: "p1", type: "database", label: "Primary SQLite", note: "Leader · term 1", dx: 0, dy: 72, config: { role: "primary", term: 1, schemaSql: KV_SCHEMA } },
      { key: "r1", ref: "r1", type: "database", label: "Replica 1 SQLite", note: "Sync follower", dx: 264, dy: 0, config: { role: "replica", term: 1, syncReplication: true, replicationLagMs: 0, schemaSql: KV_SCHEMA } },
      { key: "r2", ref: "r2", type: "database", label: "Replica 2 SQLite", note: "Sync follower", dx: 264, dy: 144, config: { role: "replica", term: 1, syncReplication: true, replicationLagMs: 0, schemaSql: KV_SCHEMA } },
    ],
    edges: [
      { from: "p1", to: "r1", label: "Sync Raft" },
      { from: "p1", to: "r2", label: "Sync Raft" },
    ],
  },
];

const isBasisLevel = (level) => Boolean(level?.code?.startsWith("B"));

/**
 * Freebuild Sandbox: every stamp is unlocked for composing full systems.
 * Basis Vector levels: a stamp unlocks once its own vector is mastered (3★).
 */
export function stampUnlocked(stamp, level, progress = {}) {
  if (!isBasisLevel(level)) return true;
  return Number(progress?.[stamp.levelId]?.stars || 0) >= 3;
}

export const stampLockHint = (stamp) => `Master ${stamp.code} (3★) to unlock — or try in Sandbox`;

/** A stamp with each part's schema / seed taken from its vector's reference design (when `levels` has it). */
export function resolveStamp(stamp, levels = []) {
  const ref = levels.find((l) => l.id === stamp.levelId)?.solutionGraph;
  return {
    ...stamp,
    nodes: stamp.nodes.map((p) => {
      const src = ref?.nodes?.find((n) => n.id === p.ref && n.type === p.type);
      const config = { ...(p.config || {}) };
      if (src?.config?.schemaSql) config.schemaSql = src.config.schemaSql;
      if (src?.config?.seedSql) config.seedSql = src.config.seedSql;
      return { ...p, config };
    }),
    edges: stamp.edges.map((e) => ({ ...e })),
  };
}

/** Paint the popover card. `onStamp(stamp)` for an unlocked row, `onLocked(stamp)` for a locked one. */
export function renderBackpack({ container, level, progress, onStamp, onLocked }) {
  const sandbox = !isBasisLevel(level);
  const open = STAMPS.filter((s) => stampUnlocked(s, level, progress)).length;
  container.innerHTML = `
    <div class="backpack-head">
      <span class="kicker">Backpack · pattern stamps</span>
      <span class="backpack-count">${`${open}/${STAMPS.length} unlocked`}</span>
    </div>
    <ul class="stamp-list">${STAMPS.map((s) => {
      const unlocked = stampUnlocked(s, level, progress);
      const dots = s.nodes.map((n) => `<i class="type-${esc(n.type)}"></i>`).join("");
      return `<li><button type="button" class="stamp-card ${unlocked ? "" : "is-locked"}" data-stamp="${esc(s.id)}" aria-disabled="${unlocked ? "false" : "true"}" title="${esc(unlocked ? `Drop ${s.title} onto the canvas (undo with ⌘Z)` : stampLockHint(s))}">
        <span class="level-code">${esc(s.code)}</span>
        <span class="stamp-text"><strong>${esc(s.title)}</strong><em>${esc(unlocked ? s.parts : stampLockHint(s))}</em></span>
        <span class="stamp-end">${unlocked ? `<span class="stamp-dots" aria-hidden="true">${dots}</span>` : icon("lock", 13)}</span>
      </button></li>`;
    }).join("")}</ul>
    <p class="backpack-foot">${sandbox ? "Compose full systems: Messages API = Rate Limiter + Cache + Resumable Stream." : "A stamp drops pre-wired onto a clear area. Earn 3★ on a vector to carry its pattern."}</p>`;
  container.querySelectorAll("[data-stamp]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const stamp = STAMPS.find((s) => s.id === btn.getAttribute("data-stamp"));
      if (!stamp) return;
      if (stampUnlocked(stamp, level, progress)) onStamp?.(stamp);
      else onLocked?.(stamp);
    })
  );
}

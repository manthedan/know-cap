// Learning-loop helpers: "why it works" takeaways, learner-vs-reference graph diff, architect ranks.
import { NODE_TYPE_MAP } from "./canvas.js";

/** One-line systems takeaway shown on every passed challenge. */
const WHY = {
  "07-job-scheduler:happy": "The API persists the job before enqueueing, so the queue is only a delivery hint — SQLite stays the source of truth.",
  "07-job-scheduler:crash_worker": "A lease is a promise with a deadline: no heartbeat means the queue re-delivers the job to another worker.",
  "07-job-scheduler:poison_dlq": "Bounded retries plus a DLQ turn an infinite crash loop into one parked row a human can inspect.",
  "07-job-scheduler:noisy_tenant": "Per-tenant round-robin makes wait time depend on your own backlog, not your noisiest neighbour's.",
  "08-rate-limiter:happy": "The gateway counts per window and rejects at the edge, so excess load never reaches the service.",
  "08-rate-limiter:race": "Check-and-decrement runs as one atomic Lua script, so two gateways can never both spend the last token.",
  "08-rate-limiter:store_down": "An explicit outage policy makes the availability-vs-protection trade a decision instead of a 500.",
  "10-corpus-search:happy": "The coordinator fans out to every shard and merges ranked hits — each shard only searches its slice.",
  "10-corpus-search:slow_shard": "A hedged request races a replica against the straggler, so tail latency follows the fastest copy.",
  "10-corpus-search:shard_crash": "Replicas (or explicit partial results) turn a dead shard into a degraded answer instead of an outage.",
  "10-corpus-search:nrt_index": "Writes land on a durable index stream first; shards consume it asynchronously, keeping writes fast and search fresh.",
  "11-chat-delivery:happy": "The server, not the client, assigns the sequence number — one authority per conversation.",
  "11-chat-delivery:dedup": "The client-generated message id is an idempotency key: a retry finds the first write and returns it.",
  "11-chat-delivery:gap_catchup": "The store is the truth and the socket is just a hint — on reconnect the client asks for everything after its last seq.",
  "11-chat-delivery:ordering": "A single monotonic counter per conversation gives every reader the same total order.",
  "12-versioned-pastebin:happy": "Small payloads stay inline: one row read, no second hop.",
  "12-versioned-pastebin:offload": "Above the threshold the row stores only a pointer; bytes live in object storage where they are cheap.",
  "12-versioned-pastebin:cas": "Compare-and-swap on expected_version makes the loser of a race retry instead of silently erasing work.",
  "12-versioned-pastebin:cas_dedup": "Keying blobs by SHA-256 means identical content is the same object — reverts cost zero new bytes.",
  "13-live-log-streamer:happy": "The API returns 202 at once and a worker does the long work, so no request holds a connection hostage.",
  "13-live-log-streamer:wifi_drop": "Chunks are appended to a replayable stream; Last-Event-ID tells the server exactly where to resume.",
  "13-live-log-streamer:cancel": "Cancellation is cooperative: the worker polls a flag between chunks and stops burning compute.",
  "17-distributed-cache-routing:happy": "Cache-aside: miss, read origin, populate — the next read never touches SQLite.",
  "17-distributed-cache-routing:stampede": "Singleflight lets one request rebuild the key while the other nine wait for its result.",
  "17-distributed-cache-routing:shard_death": "Consistent hashing only remaps the dead shard's keys; everything else stays warm.",
  "17-distributed-cache-routing:hotkey_l1": "A tiny in-process L1 absorbs the viral key so one shard isn't melted by it.",
  "18-contention-reservations:happy": "A TTL hold reserves the seat without a long transaction; confirm converts it to a durable row.",
  "18-contention-reservations:flash_sale": "The waiting room sheds load at the edge, and one atomic hold guarantees a single winner.",
  "18-contention-reservations:dup_confirm": "Confirm is idempotent: the second webhook finds the first result instead of re-applying it.",
  "18-contention-reservations:zombie_fence": "The database remembers the highest fencing token it has seen and rejects any older holder.",
  "19-metering-metrics-pipeline:happy": "Events are rolled up as they arrive, so dashboards read one row instead of scanning raw usage.",
  "19-metering-metrics-pipeline:dup_storm": "A deterministic event_id behind a UNIQUE index makes at-least-once delivery bill exactly once.",
  "19-metering-metrics-pipeline:sealed_late": "Sealed invoices are immutable; late events become explicit adjustments you can audit.",
  "20-multi-tenant-authz:happy": "Permissions are edges in a tuple graph; a check is a walk from user to document.",
  "20-multi-tenant-authz:revoke_zookie": "The zookie carries the revision the client saw, so a cache older than the revoke is never trusted.",
  "20-multi-tenant-authz:search_acl": "Filtering at query time means a revoke needs zero re-indexing to take effect.",
  "20-multi-tenant-authz:fail_closed": "When the policy store is unreachable the only safe answer to \"may I?\" is no.",
  "21-durable-workflows:happy": "Each completed step is checkpointed, so the workflow's history — not worker memory — is its state.",
  "21-durable-workflows:crash_side_effect": "The external call carries a stable idempotency key, so the retry after a crash is recognised and not re-charged.",
  "21-durable-workflows:saga_rollback": "There is no distributed rollback — a saga undoes finished steps by running their compensations in reverse.",
  "22-replicated-kv-store:happy": "Writes go through the leader and land in a durable log before being acknowledged.",
  "22-replicated-kv-store:primary_death": "An ack only after a majority has the write means any promoted replica already holds it.",
  "22-replicated-kv-store:split_brain": "Term numbers fence the past: a write stamped with an old term is rejected by everyone who has moved on.",
  "22-replicated-kv-store:stale_read": "A strong read confirms the latest commit index first, trading a little latency for never reading the past.",
  "sandbox:happy": "Your schema is the API: the REST service maps tables to routes and SQLite does the rest.",
};

export function whyItWorks(levelId, challengeId, fallback = "") {
  return WHY[`${levelId}:${challengeId}`] || fallback;
}

export const KIND_LABELS = { happy: "Happy path", chaos: "Chaos", scale: "Scale" };

// ---------------------------------------------------------------- architect ranks

export const RANKS = ["Whiteboard Rookie", "On-Call Apprentice", "Systems Builder", "Staff Architect", "Principal Engineer", "Systems Grandmaster"];
const RANK_FRACTIONS = [0, 0.06, 0.25, 0.5, 0.75, 1];

/** Progress summary across the 12 core patterns. */
export function computeMastery(levels, progress) {
  const patterns = levels.filter((l) => l.code.startsWith("P"));
  const maxXp = patterns.reduce((s, l) => s + (l.xpReward || 0), 0) || 1;
  let xp = 0;
  let stars = 0;
  for (const l of patterns) {
    xp += Math.min(l.xpReward || 0, Number(progress[l.id]?.xp || 0));
    stars += Number(progress[l.id]?.stars || 0);
  }
  const bonusXp = levels.filter((l) => !l.code.startsWith("P")).reduce((s, l) => s + Number(progress[l.id]?.xp || 0), 0);
  const thresholds = RANK_FRACTIONS.map((f) => Math.round(maxXp * f));
  let tier = 0;
  for (let i = 0; i < thresholds.length; i++) if (xp >= thresholds[i]) tier = i;
  const nextAt = tier < RANKS.length - 1 ? thresholds[tier + 1] : null;
  const span = nextAt == null ? 1 : nextAt - thresholds[tier];
  const nextUp = patterns.find((l) => Number(progress[l.id]?.stars || 0) < 3) || null;
  return {
    xp,
    totalXp: xp + bonusXp,
    maxXp,
    stars,
    maxStars: patterns.length * 3,
    tier,
    rank: RANKS[tier],
    nextRank: RANKS[tier + 1] || null,
    nextAt,
    toNext: nextAt == null ? 0 : nextAt - xp,
    tierProgress: nextAt == null ? 1 : Math.max(0, Math.min(1, (xp - thresholds[tier]) / span)),
    nextUp,
    patterns,
  };
}

// ---------------------------------------------------------------- learner graph vs reference diff

const IGNORED_KEYS = new Set(["seedSql", "seedDocs", "term"]);
const typeLabel = (t) => NODE_TYPE_MAP.get(t)?.label || t;
const normSql = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Diff the learner's live graph against the level's reference graph.
 * Returns nudges that say WHERE to look (component / setting / missing node / missing wire)
 * without giving away the exact value — the exact fix is the next rung of the hint ladder.
 */
export function diffAgainstReference(graph, reference) {
  if (!reference) return [];
  const userNodes = graph.nodes || [];
  const used = new Set();
  const match = new Map(); // reference id -> user node

  for (const r of reference.nodes) {
    const u = userNodes.find((n) => n.id === r.id && n.type === r.type);
    if (u) {
      match.set(r.id, u);
      used.add(u.id);
    }
  }
  const roleOf = (n) => n.config?.role || n.config?.mode || "";
  for (const r of reference.nodes) {
    if (match.has(r.id)) continue;
    const pool = userNodes.filter((n) => !used.has(n.id) && n.type === r.type);
    const u = pool.find((n) => roleOf(n) === roleOf(r) && (n.config?.shardId || "") === (r.config?.shardId || "")) || pool.find((n) => roleOf(n) === roleOf(r)) || (roleOf(r) ? null : pool[0]);
    if (u) {
      match.set(r.id, u);
      used.add(u.id);
    }
  }

  const diffs = [];
  const refMap = new Map(reference.nodes.map((n) => [n.id, n]));

  // 1. Components the reference has that the learner does not
  for (const r of reference.nodes) {
    if (match.has(r.id)) continue;
    const have = userNodes.filter((n) => n.type === r.type).length;
    const want = reference.nodes.filter((n) => n.type === r.type).length;
    const feeder = reference.edges.find((e) => e.to === r.id && match.has(e.from)) || reference.edges.find((e) => e.from === r.id && match.has(e.to));
    const anchor = feeder ? match.get(feeder.to === r.id ? feeder.from : feeder.to) : null;
    const role = roleOf(r);
    diffs.push({
      kind: "missing_node",
      ref: `node:${r.id}`,
      nodeType: r.type,
      locateId: anchor?.id || null,
      keys: [r.type, role, ...Object.keys(r.config || {})],
      words: [typeLabel(r.type), r.label, role],
      title: `Missing component: ${typeLabel(r.type)}`,
      text: `The reference runs ${want} ${typeLabel(r.type)} node${want === 1 ? "" : "s"}; you have ${have}. ${role ? `Look for one acting as \`${role}\`` : "Add one"}${anchor ? ` wired to ${anchor.label}` : ""}.`,
    });
  }

  // 2. Settings that differ on matched components
  for (const [rid, u] of match) {
    const r = refMap.get(rid);
    const rc = r.config || {};
    const uc = u.config || {};
    const keys = Object.keys(rc).filter((k) => !IGNORED_KEYS.has(k) && k !== "schemaSql");
    const changed = keys.filter((k) => JSON.stringify(rc[k]) !== JSON.stringify(uc[k] ?? (typeof rc[k] === "boolean" ? false : undefined)));
    for (const k of changed) {
      const isToggle = typeof rc[k] === "boolean";
      diffs.push({
        kind: "config",
        ref: `cfg:${rid}.${k}`,
        locateId: u.id,
        keys: [k],
        words: [u.label, typeLabel(u.type)],
        title: `${u.label} · ${k}`,
        text: isToggle ? `The \`${k}\` switch on ${u.label} is set differently from the reference.` : `\`${k}\` on ${u.label} uses a different value than the reference.`,
      });
    }
    if (rc.schemaSql && normSql(rc.schemaSql) !== normSql(uc.schemaSql)) {
      const mine = new Set(String(uc.schemaSql || "").split("\n").map(normSql));
      const hasUnique = String(rc.schemaSql).split("\n").some((l) => !mine.has(normSql(l)) && /unique/i.test(l));
      diffs.push({
        kind: "schema",
        ref: `schema:${rid}`,
        locateId: u.id,
        keys: ["schemaSql", "UNIQUE"],
        words: [u.label, "schema", "constraint"],
        title: `${u.label} · schema`,
        text: `The DDL on ${u.label} differs from the reference${hasUnique ? " — compare the constraints on your columns" : ""}.`,
      });
    }
  }

  // 3. Wires the reference has between components the learner already owns
  for (const e of reference.edges) {
    const a = match.get(e.from);
    const b = match.get(e.to);
    if (!a || !b) continue;
    if ((graph.edges || []).some((x) => x.from === a.id && x.to === b.id)) continue;
    diffs.push({
      kind: "missing_edge",
      ref: `edge:${e.from}>${e.to}`,
      locateId: a.id,
      keys: [],
      words: [a.label, b.label, typeLabel(b.type)],
      title: `Missing wire: ${a.label} → ${b.label}`,
      text: `The reference connects ${a.label} to ${b.label}. Drag from a port on ${a.label}.`,
    });
  }
  return diffs;
}

/**
 * Deterministic nudge bindings: for every challenge the naive baseline fails, the exact reference
 * differences that challenge depends on (`cfg:<refNode>.<key>`, `node:<refNode>`, `schema:<refNode>`).
 * Derived by reverting each reference difference in isolation and re-running the evaluator, so a
 * failed challenge always points at its own component / setting — never at an unrelated gap.
 */
export const CHALLENGE_NUDGES = {
  "07-job-scheduler:crash_worker": ["cfg:q.leaseTimeoutMs", "node:w2", "cfg:w1.heartbeatEnabled"],
  "07-job-scheduler:poison_dlq": ["cfg:q.dlqEnabled"],
  "07-job-scheduler:noisy_tenant": ["cfg:q.mode"],
  "08-rate-limiter:race": ["cfg:gw1.rateLimitMode", "cfg:gw2.rateLimitMode", "cfg:cache.mode"],
  "08-rate-limiter:store_down": ["cfg:gw1.failPolicy", "cfg:gw2.failPolicy"],
  "10-corpus-search:slow_shard": ["cfg:coord.hedgedRequestsEnabled", "node:s2r"],
  "10-corpus-search:shard_crash": ["node:s2r", "cfg:coord.allowPartialResults"],
  "10-corpus-search:nrt_index": ["node:q"],
  "11-chat-delivery:dedup": ["cfg:svc.idempotencyEnabled", "schema:db"],
  "11-chat-delivery:gap_catchup": ["cfg:cli.gapCatchupOnReconnect"],
  "12-versioned-pastebin:offload": ["node:s3"],
  "12-versioned-pastebin:cas": ["cfg:api.optimisticCasEnabled"],
  "12-versioned-pastebin:cas_dedup": ["node:s3"],
  "13-live-log-streamer:wifi_drop": ["cfg:cli.reconnectWithLastEventId", "cfg:gw.streamingMode", "node:stream"],
  "13-live-log-streamer:cancel": ["cfg:w.activeCancelCheck"],
  "17-distributed-cache-routing:stampede": ["cfg:svc.singleflightEnabled"],
  "17-distributed-cache-routing:shard_death": ["cfg:svc.routingStrategy", "cfg:gw.routingStrategy"],
  "17-distributed-cache-routing:hotkey_l1": ["node:l1"],
  "18-contention-reservations:flash_sale": ["cfg:gw.waitingRoomEnabled"],
  "18-contention-reservations:dup_confirm": ["cfg:api.idempotencyEnabled"],
  "18-contention-reservations:zombie_fence": ["cfg:api.fencingTokensEnabled", "cfg:db.fencingEnforced"],
  "19-metering-metrics-pipeline:dup_storm": ["cfg:api.idempotencyEnabled", "cfg:db.uniqueDedupIndex"],
  "19-metering-metrics-pipeline:sealed_late": ["cfg:api.immutableInvoiceLedger"],
  "20-multi-tenant-authz:revoke_zookie": ["cfg:cli.passMinRevisionZookie", "cfg:api.authzEnforcement", "cfg:az.watermarkEnabled"],
  "20-multi-tenant-authz:search_acl": ["cfg:az.zeroReindexAcl"],
  "20-multi-tenant-authz:fail_closed": ["cfg:api.authzFailClosed"],
  "21-durable-workflows:crash_side_effect": ["cfg:w.externalIdempotencyEnabled", "cfg:ext.externalIdempotencyEnabled", "cfg:w.stepCheckpointEnabled"],
  "21-durable-workflows:saga_rollback": ["cfg:api.sagaCompensationEnabled"],
  "22-replicated-kv-store:primary_death": ["cfg:coord.quorumWrite", "cfg:r1.syncReplication", "cfg:r2.syncReplication"],
  "22-replicated-kv-store:split_brain": ["cfg:coord.termFencingEnabled"],
  "22-replicated-kv-store:stale_read": ["cfg:cli.readMode", "cfg:r1.replicationLagMs", "cfg:r2.replicationLagMs"],
};

/**
 * Pick the nudges for one failed challenge.
 *  1. Bound challenge: exactly the reference differences listed for (levelId, challengeId), in order.
 *     If the learner has already fixed all of them, only structural gaps (missing components /
 *     wires) are offered — never unrelated settings.
 *  2. Unbound challenge (sandbox, custom): keyword relevance against the hint, as a best effort.
 * Returns { nudges, exact, total, bound, settled }.
 */
export function nudgesForChallenge(diffs, result, levelId = null) {
  const list = diffs || [];
  const refs = levelId ? CHALLENGE_NUDGES[`${levelId}:${result?.id}`] : null;
  if (refs) {
    const picked = refs.map((r) => list.find((d) => d.ref === r)).filter(Boolean);
    if (picked.length) return { nudges: picked.slice(0, 3), exact: true, total: list.length, bound: true, settled: false };
    const structural = list.filter((d) => d.kind === "missing_node" || d.kind === "missing_edge").slice(0, 3);
    return { nudges: structural, exact: false, total: list.length, bound: true, settled: true };
  }
  const hay = `${result?.hint || ""} ${result?.description || ""} ${result?.title || ""}`.toLowerCase();
  const scored = list.map((d) => {
    let score = 0;
    for (const k of d.keys) if (k && hay.includes(String(k).toLowerCase())) score += 3;
    for (const w of d.words) if (w && String(w).length > 2 && hay.includes(String(w).toLowerCase())) score += 1;
    return { d, score };
  });
  const relevant = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  const picked = (relevant.length ? relevant : scored).slice(0, 3).map((x) => x.d);
  return { nudges: picked, exact: relevant.length > 0, total: list.length, bound: false, settled: false };
}

/** Structural signature of a graph: ids, types, config and wiring — NOT positions, labels or notes. */
export function graphSignature(graph) {
  const nodes = (graph?.nodes || []).map((n) => [n.id, n.type, Object.keys(n.config || {}).sort().map((k) => [k, n.config[k]])]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const edges = (graph?.edges || []).map((e) => `${e.from}>${e.to}`).sort();
  return JSON.stringify([nodes, edges]);
}

// ---------------------------------------------------------------- constraint-guided wiring

const STORE_NAMES = { database: "SQLite", authz: "the AuthZ DB", cache: "Redis", queue: "a queue", storage: "the object store", worker: "a worker" };
const PASSIVE = new Set(["database", "authz", "cache", "storage"]);

/** source -> target -> [roleHint, defaultLabel] for every wire that respects the layering. */
const VALID_WIRES = {
  client: { gateway: ["+ Enter via edge", "HTTPS"], service: ["+ Call API", "HTTP"] },
  gateway: {
    service: ["+ Route upstream", "HTTP"],
    gateway: ["+ Chain edge tier", "HTTP"],
    cache: ["+ Rate-limit store", "Lua"],
    client: ["+ Push stream (SSE)", "SSE"],
  },
  service: {
    database: ["+ Persist SQL", "SQL"],
    cache: ["+ Read-through cache", "Cache"],
    queue: ["+ Enqueue async work", "Enqueue"],
    storage: ["+ Offload blobs", "S3"],
    worker: ["+ Dispatch work", "RPC"],
    authz: ["+ Check permission", "AuthZ"],
    service: ["+ Call downstream API", "HTTP"],
    client: ["+ Push stream (SSE)", "SSE"],
  },
  queue: { worker: ["+ Lease jobs", "Pull"], database: ["+ Batch flush", "Flush"] },
  worker: {
    database: ["+ Write results", "SQL"],
    cache: ["+ Publish to stream", "XADD"],
    storage: ["+ Store output", "S3"],
    queue: ["+ Re-enqueue", "Enqueue"],
    worker: ["+ Call side effect", "RPC"],
    service: ["+ Callback API", "HTTP"],
    authz: ["+ Check permission", "AuthZ"],
  },
  database: { database: ["+ Replicate", "Replicate"] },
};

/**
 * "What snaps to what": does a wire from `sourceType` to `targetType` respect the usual layering?
 * Returns `{ valid, roleHint, defaultLabel, reason }` — `reason` is set only for an anti-pattern.
 * Pure; the canvas shows `roleHint` on the hovered target while a wire is being dragged.
 */
export function describeConnection(sourceType, targetType) {
  const ok = VALID_WIRES[sourceType]?.[targetType];
  if (ok) return { valid: true, roleHint: ok[0], defaultLabel: ok[1], reason: "" };
  const src = typeLabel(sourceType);
  const tgt = typeLabel(targetType);
  const bad = (roleHint, reason) => ({ valid: false, roleHint, defaultLabel: "", reason });
  if (!NODE_TYPE_MAP.has(sourceType) || !NODE_TYPE_MAP.has(targetType)) return bad("Unknown component", "Both ends of a wire must be components.");
  if (sourceType === "client") return bad("Route via API", `Clients talk to an API or Gateway, not directly to ${STORE_NAMES[targetType] || tgt}.`);
  if (targetType === "client") return bad("Route via API", `${src} never calls a client — an API reads it and answers the client.`);
  if (sourceType === "gateway") return bad("Route via API", `A Gateway routes and limits; ${STORE_NAMES[targetType] || tgt} belongs behind a service.`);
  if (sourceType === "queue") return bad("Workers pull", "A queue is drained by workers — wire Queue → Worker.");
  if (PASSIVE.has(sourceType)) return bad("Reverse the wire", `${src} is passive: callers wire into it, it never calls out.`);
  if (targetType === "gateway") return bad("Reverse the wire", "A Gateway sits in front: wire Gateway → API, not back into it.");
  return bad("Unusual wire", `${src} → ${tgt} skips a layer; check the direction.`);
}

// ---------------------------------------------------------------- ordered middleware pipeline

const QUEUE_LABEL = { fair_tenant_queue: "Fair Queue", fifo: "FIFO Queue", partitioned_log: "Partitioned Log" };
const LIMITER_LABEL = { atomic_token_bucket: "Lua", naive_check_act: "check-then-act", local_batch_lease: "local lease" };
const ROUTE_LABEL = { round_robin: "round-robin", consistent_hash: "hash ring", consistent_hash_bounded: "bounded hash", sticky_session: "sticky" };
const kb = (bytes) => `${Math.round(Number(bytes) / 1024)}KB`;

/**
 * The ordered execution steps a `gateway` or `service` node runs for one request, derived from its
 * role, its config and what it is wired to. Pure. Each step is
 *   { id, label, state: "on" | "off" | "missing", kind: "fixed" | "toggle" | "wire", n, patch?, hint }
 *  - `toggle` steps flip a real config knob: `patch` is the config change a click applies.
 *  - `wire` steps exist only when the node is wired to that kind of component (`missing` otherwise).
 *  - `n` numbers the steps that actually run, in order (null for off / missing steps).
 * Returns [] for every other node type.
 */
export function buildNodePipeline(node, graph) {
  if (!node || (node.type !== "gateway" && node.type !== "service")) return [];
  const c = node.config || {};
  const nodes = graph?.nodes || [];
  const out = (graph?.edges || []).filter((e) => e.from === node.id).map((e) => nodes.find((n) => n.id === e.to)).filter(Boolean);
  const wired = (type, pred = () => true) => out.filter((n) => n.type === type && pred(n));
  const steps = [];
  const fixed = (id, label, hint = "") => steps.push({ id, label, state: "on", kind: "fixed", hint });
  const toggle = (id, label, on, onPatch, offPatch, hint = "") => steps.push({ id, label, state: on ? "on" : "off", kind: "toggle", patch: on ? offPatch : onPatch, hint });
  const bool = (id, label, key, hint) => toggle(id, label, Boolean(c[key]), { [key]: true }, { [key]: false }, hint);
  const wire = (id, label, list, hint) => steps.push({ id, label, state: list.length ? "on" : "missing", kind: "wire", hint });

  if (node.type === "gateway") {
    const mode = c.rateLimitMode && c.rateLimitMode !== "none" ? c.rateLimitMode : null;
    const limiting = Boolean(c.rateLimitEnabled) || Boolean(mode);
    fixed("ingress", "Ingress", "Terminates the client connection.");
    toggle(
      "rate_limit",
      `Rate Limit${limiting && mode ? ` (${LIMITER_LABEL[mode] || mode})` : !limiting ? " (Lua)" : ""}`,
      limiting,
      { rateLimitEnabled: true, rateLimitMode: mode || "atomic_token_bucket" },
      { rateLimitEnabled: false, rateLimitMode: "none" },
      "Rejects excess traffic with 429 before it reaches a service."
    );
    bool("waiting_room", "Waiting Room", "waitingRoomEnabled", "Sheds flash-sale load at the edge.");
    if (c.streamingMode != null) toggle("resumable", "Resumable SSE", c.streamingMode === "resumable_stream", { streamingMode: "resumable_stream" }, { streamingMode: "proxy" }, "Replays missed chunks after a reconnect.");
    fixed("route", `Route Upstream${c.routingStrategy ? ` (${ROUTE_LABEL[c.routingStrategy] || c.routingStrategy})` : ""}`, "Forwards the admitted request to a service.");
  } else {
    const dbs = wired("database");
    const caches = wired("cache");
    const queues = wired("queue");
    const workers = wired("worker");
    const role = c.role || "generic_rest";
    switch (role) {
      case "job_api":
        bool("idempotency", "Idempotency Check", "idempotencyEnabled", "A retried submit returns the first job.");
        wire("persist", "Persist SQLite", dbs, "The job row is the source of truth.");
        wire("enqueue", `Enqueue ${QUEUE_LABEL[queues[0]?.config?.mode] || "Queue"}`, queues, "The queue is only a delivery hint.");
        break;
      case "authz_api":
        toggle("zookie", "Zookie Watermark", c.authzEnforcement === "zookie_watermark", { authzEnforcement: "zookie_watermark" }, { authzEnforcement: "cached_no_watermark" }, "Refuses cached answers older than the last revoke.");
        wire("decision_cache", "Decision Cache", caches, "Skips the graph walk on a fresh hit.");
        wire("tuple_eval", "Tuple Graph Eval", wired("authz"), "Walks user → team → document tuples.");
        break;
      case "reservation_api":
        bool("idempotency", "Idempotency", "idempotencyEnabled", "A duplicate confirm finds the first result.");
        bool("fence", "Monotonic Fence", "fencingTokensEnabled", "Every hold gets a bigger token; zombies are rejected.");
        wire("hold", "Atomic Hold SQL", dbs, "One conditional UPDATE picks a single winner.");
        break;
      case "rate_limit_api":
        fixed("handle", "Handle Request", "Only traffic the gateway admitted arrives here.");
        wire("audit", "Audit Log SQL", dbs, "Records each admitted call.");
        break;
      case "search_coordinator":
        wire("scatter", "Scatter to Shards", workers, "Fans the query out to every shard.");
        bool("hedge", "Hedge Slow Shard", "hedgedRequestsEnabled", "Races a replica against a straggler.");
        bool("partial", "Partial Results", "allowPartialResults", "Answers with the healthy shards.");
        fixed("merge", "Merge & Rank", "Merges per-shard top-k into one ranking.");
        break;
      case "chat_server":
        bool("dedup", "Dedup Message ID", "idempotencyEnabled", "A retried send finds the first write.");
        wire("persist", "Assign Seq + Persist", dbs, "One monotonic counter per conversation.");
        wire("fanout", "Fan-out PubSub", caches, "Pushes the message to live subscribers.");
        break;
      case "pastebin_api":
        bool("cas", "Optimistic CAS", "optimisticCasEnabled", "A stale expected_version is rejected.");
        wire("offload", `Blob Offload${c.inlineThresholdBytes ? ` >${kb(c.inlineThresholdBytes)}` : ""}`, wired("storage"), "Big bodies go to object storage.");
        wire("commit", "Commit Metadata SQL", dbs, "The row keeps the pointer and version.");
        break;
      case "log_api":
        wire("run_state", "Persist Run State", dbs, "The run row tracks status and cancel.");
        wire("dispatch", "Dispatch Worker", workers, "Returns 202; a worker does the long work.");
        wire("replay", "Replay Stream", caches, "Resumes from Last-Event-ID.");
        break;
      case "cache_proxy":
        wire("l1", "L1 Micro-Cache", wired("cache", (n) => n.config?.mode === "l1_microcache"), "A tiny hot tier absorbs the viral key.");
        wire("l2", `L2 Shard${c.routingStrategy ? ` (${ROUTE_LABEL[c.routingStrategy] || c.routingStrategy})` : ""}`, wired("cache", (n) => n.config?.mode !== "l1_microcache"), "Hashes the key to one cache shard.");
        bool("singleflight", "Singleflight", "singleflightEnabled", "Concurrent misses share one origin read.");
        wire("origin", "Origin SQLite Read", dbs, "Only a miss reaches the database.");
        break;
      case "metering_api":
        bool("dedup", "Event Dedup", "idempotencyEnabled", "At-least-once delivery bills exactly once.");
        bool("sealed", "Sealed-Invoice Guard", "immutableInvoiceLedger", "Late usage becomes an adjustment.");
        wire("rollup", "Rollup SQL", dbs, "Aggregates are updated as events arrive.");
        break;
      case "workflow_api":
        wire("checkpoint", "Checkpoint History", dbs, "History, not worker memory, is the state.");
        wire("step", "Run Step on Worker", workers, "Each step runs on a workflow worker.");
        bool("saga", "Saga Compensation", "sagaCompensationEnabled", "Undoes finished steps in reverse.");
        break;
      case "kv_coordinator":
        bool("term", "Term Fence", "termFencingEnabled", "Writes from an old leader term are rejected.");
        wire("write", "Write Primary", dbs, "The leader appends to its log first.");
        bool("quorum", "Quorum Ack", "quorumWrite", "Acks only after a majority has the write.");
        break;
      default:
        bool("idempotency", "Idempotency", "idempotencyEnabled", "A retry returns the first result.");
        wire("cache", "Cache-Aside Read", caches, "A hit never touches SQLite.");
        wire("sql", "SQL CRUD", dbs, "Tables map to REST routes.");
    }
  }
  let n = 0;
  return steps.map((s) => ({ ...s, n: s.state === "on" ? ++n : null }));
}

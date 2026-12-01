import crypto from "node:crypto";

/**
 * Real toy in-memory Redis / Cache node runtime.
 * Supports KV + TTL, Redis Lua atomic token buckets, Redis Streams (XADD/XREAD),
 * L1 hot micro-cache, and singleflight lock coordination.
 */
export class CacheNodeRuntime {
  constructor(nodeId, config = {}) {
    this.nodeId = nodeId;
    this.config = { ...config };
    this.kv = new Map(); // key -> { value, version, expiresAt, hits }
    this.buckets = new Map(); // key -> { tokens, capacity, lastRefill }
    this.streams = new Map(); // streamKey -> [{ id, seq, data, ts }]
    this.locks = new Map(); // key -> { owner, token, expiresAt }
    this.ops = [];
    this.stats = { hits: 0, misses: 0, writes: 0, luaCalls: 0, streamAdds: 0 };
  }

  recordOp(op, detail) {
    this.ops.push({ ts: Date.now(), op, detail });
    if (this.ops.length > 60) this.ops.shift();
  }

  get(key, now = Date.now()) {
    const entry = this.kv.get(key);
    if (!entry || (entry.expiresAt && entry.expiresAt <= now)) {
      if (entry) this.kv.delete(key);
      this.stats.misses += 1;
      this.recordOp("GET", `${key} -> MISS`);
      return null;
    }
    entry.hits += 1;
    this.stats.hits += 1;
    this.recordOp("GET", `${key} -> HIT (v${entry.version ?? 1})`);
    return entry;
  }

  set(key, value, { version = 1, ttlSeconds = null, onlyIfNewer = false } = {}, now = Date.now()) {
    const existing = this.kv.get(key);
    if (onlyIfNewer && existing && Number(existing.version ?? 0) > Number(version ?? 0)) {
      this.recordOp("SET_SKIP", `${key} stale v${version} < v${existing.version}`);
      return { ok: false, skippedStale: true, existingVersion: existing.version };
    }
    const ttl = ttlSeconds ?? Number(this.config.ttlSeconds || 60);
    const entry = {
      value,
      version: Number(version ?? 1),
      expiresAt: ttl > 0 ? now + ttl * 1000 : null,
      hits: existing ? existing.hits : 0,
    };
    this.kv.set(key, entry);
    this.stats.writes += 1;
    this.recordOp("SET", `${key} = v${entry.version} (ttl=${ttl}s)`);
    return { ok: true, entry };
  }

  del(key) {
    this.kv.delete(key);
    this.recordOp("DEL", key);
  }

  expireKey(key) {
    this.kv.delete(key);
    this.recordOp("EXPIRE", `${key} evicted/expired`);
  }

  getOrRefillBucket(key, limit, now = Date.now()) {
    const windowMs = Math.max(1000, Number(this.config.windowMs || 10000));
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: limit, capacity: limit, lastRefill: now, windowMs };
      this.buckets.set(key, b);
      return b;
    }
    if (now - b.lastRefill >= windowMs) {
      b.tokens = limit;
      b.capacity = limit;
      b.lastRefill = now;
      b.windowMs = windowMs;
    }
    return b;
  }

  retryAfterSeconds(b, now = Date.now()) {
    const windowMs = b?.windowMs || Math.max(1000, Number(this.config.windowMs || 10000));
    const remMs = Math.max(0, windowMs - (now - (b?.lastRefill ?? now)));
    return Math.max(1, Math.ceil(remMs / 1000));
  }

  /**
   * Atomic Redis Lua token bucket check-and-decrement with real window refill.
   */
  atomicTakeToken(key, limit, cost = 1, now = Date.now()) {
    this.stats.luaCalls += 1;
    if (!Number.isFinite(cost) || cost <= 0) {
      return { allowed: false, status: 400, error: "cost must be a positive finite number", remaining: 0, retryAfter: 0 };
    }
    const b = this.getOrRefillBucket(key, limit, now);
    if (b.tokens >= cost) {
      b.tokens -= cost;
      this.recordOp("EVALSHA token_bucket", `${key} cost=${cost} -> ALLOW (rem=${b.tokens})`);
      return { allowed: true, remaining: b.tokens, retryAfter: 0 };
    }
    const retryAfter = this.retryAfterSeconds(b, now);
    this.recordOp("EVALSHA token_bucket", `${key} cost=${cost} -> DENY 429 (rem=${b.tokens}, retry=${retryAfter}s)`);
    return { allowed: false, remaining: b.tokens, retryAfter };
  }

  /**
   * Non-atomic peek + decrement used to demonstrate concurrent gateway race conditions.
   */
  peekTokens(key, limit, now = Date.now()) {
    const b = this.getOrRefillBucket(key, limit, now);
    this.recordOp("GET tokens", `${key} -> ${b.tokens}`);
    return b.tokens;
  }

  decrementTokensUnchecked(key, limit, cost = 1, now = Date.now()) {
    const b = this.getOrRefillBucket(key, limit, now);
    b.tokens -= cost;
    this.recordOp("DECR tokens", `${key} -> ${b.tokens}`);
    return b.tokens;
  }

  /**
   * Redis Streams XADD / XREAD for resumable SSE/log streaming.
   */
  xadd(streamKey, data) {
    if (!this.streams.has(streamKey)) this.streams.set(streamKey, []);
    const list = this.streams.get(streamKey);
    const seq = list.length + 1;
    const entry = { id: `${seq}-0`, seq, data, ts: Date.now() };
    list.push(entry);
    this.stats.streamAdds += 1;
    this.recordOp("XADD", `${streamKey} ${entry.id}`);
    return entry;
  }

  xread(streamKey, afterSeq = 0) {
    const list = this.streams.get(streamKey) || [];
    const slice = list.filter((e) => e.seq > Number(afterSeq || 0));
    this.recordOp("XREAD", `${streamKey} > ${afterSeq} (${slice.length} events)`);
    return slice;
  }

  snapshot() {
    const keys = [];
    for (const [k, v] of this.kv.entries()) {
      keys.push({
        key: k,
        version: v.version,
        hits: v.hits,
        preview: typeof v.value === "string" ? v.value.slice(0, 60) : JSON.stringify(v.value).slice(0, 60),
      });
    }
    const buckets = [];
    for (const [k, b] of this.buckets.entries()) {
      buckets.push({ key: k, tokens: b.tokens, capacity: b.capacity });
    }
    const streams = [];
    for (const [k, list] of this.streams.entries()) {
      streams.push({ stream: k, length: list.length, latestSeq: list[list.length - 1]?.seq || 0 });
    }
    return {
      nodeId: this.nodeId,
      mode: this.config.mode || "kv_cache",
      stats: { ...this.stats },
      keys: keys.slice(0, 30),
      buckets,
      streams,
      recentOps: this.ops.slice(-15),
    };
  }
}

/**
 * Real toy Queue / Event Stream / Fair Tenant Queue runtime.
 */
export class QueueNodeRuntime {
  constructor(nodeId, config = {}) {
    this.nodeId = nodeId;
    this.config = { ...config };
    this.items = []; // { id, tenantId, payload, attempts, status, leaseOwner, leaseUntil, seq }
    this.dlq = [];
    this.seenDedupIds = new Set();
    this.tenantOrder = [];
    this.tenantCursor = 0;
    this.nextSeq = 1;
    this.ops = [];
  }

  recordOp(op, detail) {
    this.ops.push({ ts: Date.now(), op, detail });
    if (this.ops.length > 60) this.ops.shift();
  }

  enqueue({ id, tenantId = "default", payload = {}, dedupKey = null }) {
    if (this.config.dedupWindowEnabled && dedupKey && this.seenDedupIds.has(dedupKey)) {
      this.recordOp("DEDUP_DROP", `${dedupKey} already seen`);
      return { ok: true, deduplicated: true, item: null };
    }
    if (dedupKey) this.seenDedupIds.add(dedupKey);
    const item = {
      id: id || `msg_${this.nextSeq}`,
      seq: this.nextSeq++,
      tenantId,
      payload,
      attempts: 0,
      status: "READY", // READY | LEASED | DONE | DLQ
      leaseOwner: null,
      leaseUntil: 0,
      createdAt: Date.now(),
    };
    this.items.push(item);
    if (!this.tenantOrder.includes(tenantId)) {
      this.tenantOrder.push(tenantId);
    }
    this.recordOp("ENQUEUE", `${item.id} (tenant=${tenantId}, seq=${item.seq})`);
    return { ok: true, deduplicated: false, item };
  }

  /**
   * Reclaim expired leases when a worker crashed without sending heartbeats.
   */
  reclaimExpired(now = Date.now()) {
    const reclaimed = [];
    for (const item of this.items) {
      if (item.status === "LEASED" && item.leaseUntil <= now) {
        item.status = "READY";
        item.leaseOwner = null;
        reclaimed.push(item);
        this.recordOp("LEASE_EXPIRED", `${item.id} reclaimed for retry`);
      }
    }
    return reclaimed;
  }

  /**
   * Dequeue next READY item using either FIFO or Fair Multi-Tenant Round-Robin.
   */
  dequeue(workerId, now = Date.now()) {
    this.reclaimExpired(now);
    const ready = this.items.filter((i) => i.status === "READY");
    if (ready.length === 0) return null;

    let chosen = null;
    if (this.config.mode === "fair_tenant_queue" || this.config.mode === "partitioned_log") {
      // Round-robin across active tenants so a noisy whale never starves small tenants
      const activeTenants = [...new Set(ready.map((i) => i.tenantId))];
      if (activeTenants.length > 0) {
        for (let step = 0; step < this.tenantOrder.length; step++) {
          const idx = (this.tenantCursor + step) % this.tenantOrder.length;
          const t = this.tenantOrder[idx];
          const match = ready.find((i) => i.tenantId === t);
          if (match) {
            chosen = match;
            this.tenantCursor = (idx + 1) % this.tenantOrder.length;
            break;
          }
        }
      }
    }
    if (!chosen) chosen = ready[0];

    const leaseMs = Number(this.config.leaseTimeoutMs || 3000);
    chosen.status = "LEASED";
    chosen.attempts += 1;
    chosen.leaseOwner = workerId;
    chosen.leaseUntil = now + leaseMs;
    this.recordOp("LEASE", `${chosen.id} -> ${workerId} (attempt ${chosen.attempts})`);
    return chosen;
  }

  findItem(itemOrId) {
    if (itemOrId && typeof itemOrId === "object" && itemOrId.seq != null) {
      return this.items.find((i) => i.seq === itemOrId.seq) || null;
    }
    if (typeof itemOrId === "number") {
      return this.items.find((i) => i.seq === itemOrId) || null;
    }
    return (
      this.items.find((i) => i.id === itemOrId && i.status === "LEASED") ||
      this.items.find((i) => i.id === itemOrId) ||
      null
    );
  }

  ack(itemOrId) {
    const item = this.findItem(itemOrId);
    if (!item) return false;
    item.status = "DONE";
    item.leaseOwner = null;
    this.recordOp("ACK", `${item.id} (seq=${item.seq}) DONE`);
    return true;
  }

  nack(itemOrId, reason = "failed") {
    const item = this.findItem(itemOrId);
    if (!item) return { dlq: false };
    const maxAttempts = Number(this.config.maxAttempts || 3);
    if (this.config.dlqEnabled && item.attempts >= maxAttempts) {
      item.status = "DLQ";
      item.leaseOwner = null;
      this.dlq.push({ ...item, reason });
      this.recordOp("DLQ", `${item.id} moved to DLQ after ${item.attempts} attempts (${reason})`);
      return { dlq: true, item };
    }
    item.status = "READY";
    item.leaseOwner = null;
    this.recordOp("RETRY", `${item.id} requeued (attempt ${item.attempts}/${maxAttempts})`);
    return { dlq: false, item };
  }

  snapshot() {
    const counts = { READY: 0, LEASED: 0, DONE: 0, DLQ: 0 };
    for (const i of this.items) counts[i.status] = (counts[i.status] || 0) + 1;
    return {
      nodeId: this.nodeId,
      mode: this.config.mode || "fifo",
      counts,
      depth: counts.READY + counts.LEASED,
      dlqCount: this.dlq.length,
      items: this.items.slice(-20).map((i) => ({
        id: i.id,
        seq: i.seq,
        tenantId: i.tenantId,
        status: i.status,
        attempts: i.attempts,
        leaseOwner: i.leaseOwner,
      })),
      dlq: this.dlq.slice(-10),
      recentOps: this.ops.slice(-15),
    };
  }
}

/**
 * Real toy Content-Addressed Object Storage (S3 / CAS Blob Store).
 */
export class StorageNodeRuntime {
  constructor(nodeId, config = {}) {
    this.nodeId = nodeId;
    this.config = { ...config };
    this.blobs = new Map(); // key -> { key, sha256, bytes, content, refs, createdAt }
    this.ops = [];
    this.stats = { puts: 0, dedupHits: 0, totalLogicalBytes: 0, totalStoredBytes: 0 };
  }

  recordOp(op, detail) {
    this.ops.push({ ts: Date.now(), op, detail });
    if (this.ops.length > 60) this.ops.shift();
  }

  put(content, logicalBytes = null) {
    const text = typeof content === "string" ? content : JSON.stringify(content);
    const bytes = logicalBytes ?? Buffer.byteLength(text, "utf8");
    const sha256 = crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
    const key = this.config.contentAddressed ? `cas/${sha256}` : `obj/${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    this.stats.puts += 1;
    this.stats.totalLogicalBytes += bytes;

    if (this.config.contentAddressed && this.blobs.has(key)) {
      const existing = this.blobs.get(key);
      existing.refs += 1;
      this.stats.dedupHits += 1;
      this.recordOp("PUT_DEDUP", `${key} (${bytes} B, refs=${existing.refs})`);
      return { key, sha256, bytes, deduplicated: true };
    }

    this.blobs.set(key, {
      key,
      sha256,
      bytes,
      content: text,
      refs: 1,
      createdAt: Date.now(),
    });
    this.stats.totalStoredBytes += bytes;
    this.recordOp("PUT", `${key} (${bytes} B)`);
    return { key, sha256, bytes, deduplicated: false };
  }

  get(key) {
    const blob = this.blobs.get(key) || null;
    this.recordOp("GET", `${key} -> ${blob ? "200" : "404"}`);
    return blob;
  }

  snapshot() {
    return {
      nodeId: this.nodeId,
      contentAddressed: Boolean(this.config.contentAddressed),
      stats: { ...this.stats },
      blobs: [...this.blobs.values()].slice(-20).map((b) => ({
        key: b.key,
        sha256: b.sha256,
        bytes: b.bytes,
        refs: b.refs,
        preview: b.content.slice(0, 60),
      })),
      recentOps: this.ops.slice(-15),
    };
  }
}

/**
 * Real toy Worker / Search Shard / External Side-Effect Target runtime.
 */
export class WorkerNodeRuntime {
  constructor(nodeId, config = {}) {
    this.nodeId = nodeId;
    this.config = { ...config };
    this.invertedIndex = new Map(); // term -> Map<docId, { score, title, snippet }>
    this.docs = new Map(); // docId -> { title, body }
    this.externalLedger = new Map(); // idempotencyKey -> result (for crash-after-side-effect tests)
    this.externalCalls = []; // every call received (detects double charges!)
    this.processedCount = 0;
    this.ops = [];
  }

  recordOp(op, detail) {
    this.ops.push({ ts: Date.now(), op, detail });
    if (this.ops.length > 60) this.ops.shift();
  }

  indexDoc(docId, title, body) {
    // Remove obsolete postings for this docId before publishing updated terms
    if (this.docs.has(docId)) {
      for (const [term, postings] of this.invertedIndex.entries()) {
        if (postings.delete(docId) && postings.size === 0) {
          this.invertedIndex.delete(term);
        }
      }
    }
    this.docs.set(docId, { title, body });
    const tokens = `${title} ${body}`
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    const freq = new Map();
    for (const t of tokens) freq.set(t, (freq.get(t) || 0) + 1);
    for (const [term, count] of freq.entries()) {
      if (!this.invertedIndex.has(term)) this.invertedIndex.set(term, new Map());
      this.invertedIndex.get(term).set(docId, {
        doc_id: docId,
        title,
        score: Number((count * (title.toLowerCase().includes(term) ? 2.0 : 1.0)).toFixed(2)),
        snippet: body.slice(0, 90),
      });
    }
    this.processedCount += 1;
    this.recordOp("INDEX", `${docId} (${freq.size} terms)`);
  }

  search(query, k = 5) {
    const terms = (query || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean);
    const scores = new Map();
    for (const t of terms) {
      const postings = this.invertedIndex.get(t);
      if (!postings) continue;
      for (const [docId, info] of postings.entries()) {
        const cur = scores.get(docId) || { ...info, score: 0 };
        cur.score = Number((cur.score + info.score).toFixed(2));
        scores.set(docId, cur);
      }
    }
    const results = [...scores.values()].sort((a, b) => b.score - a.score).slice(0, k);
    this.recordOp("SEARCH", `q="${query}" -> ${results.length} hits`);
    return results;
  }

  executeSideEffect({ action, idempotencyKey = null, payload = {} }) {
    if (this.config.externalIdempotencyEnabled && idempotencyKey && this.externalLedger.has(idempotencyKey)) {
      const cached = this.externalLedger.get(idempotencyKey);
      this.recordOp("SIDE_EFFECT_DEDUP", `${action} key=${idempotencyKey} -> replay cached`);
      return { ok: true, deduplicated: true, result: cached };
    }
    const call = {
      callId: `ext_${this.externalCalls.length + 1}`,
      action,
      idempotencyKey,
      payload,
      ts: Date.now(),
    };
    this.externalCalls.push(call);
    this.processedCount += 1;
    if (idempotencyKey) {
      this.externalLedger.set(idempotencyKey, call);
    }
    this.recordOp("SIDE_EFFECT", `${action} #${this.externalCalls.length} (key=${idempotencyKey || "none"})`);
    return { ok: true, deduplicated: false, result: call };
  }

  snapshot() {
    return {
      nodeId: this.nodeId,
      role: this.config.role || "job_worker",
      processedCount: this.processedCount,
      indexedDocs: this.docs.size,
      indexedTerms: this.invertedIndex.size,
      externalCallCount: this.externalCalls.length,
      externalCalls: this.externalCalls.slice(-10),
      recentOps: this.ops.slice(-15),
    };
  }
}

/**
 * Consistent hash ring with virtual nodes + optional bounded-load spillover.
 */
export function selectConsistentHashNode(nodes, key, { vnodes = 16, boundedLoad = false, loads = null } = {}) {
  if (!nodes.length) return null;
  if (nodes.length === 1) return nodes[0];
  const hashOf = (str) =>
    parseInt(crypto.createHash("sha256").update(String(str)).digest("hex").slice(0, 8), 16);

  const ring = [];
  for (const n of nodes) {
    for (let v = 0; v < vnodes; v++) {
      ring.push({ pos: hashOf(`${n.id}#v${v}`), node: n });
    }
  }
  ring.sort((a, b) => a.pos - b.pos);
  const target = hashOf(key);
  let idx = ring.findIndex((r) => r.pos >= target);
  if (idx === -1) idx = 0;

  if (!boundedLoad || !loads) return ring[idx].node;

  const avg = Math.max(1, [...loads.values()].reduce((a, b) => a + b, 0) / nodes.length);
  const cap = Math.ceil(avg * 1.25) + 1;
  for (let i = 0; i < ring.length; i++) {
    const candidate = ring[(idx + i) % ring.length].node;
    if ((loads.get(candidate.id) || 0) < cap) {
      return candidate;
    }
  }
  return ring[idx].node;
}

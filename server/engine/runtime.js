import crypto from "node:crypto";
import { SqliteNodeRuntime } from "./sqlite-node.js";
import {
  CacheNodeRuntime,
  QueueNodeRuntime,
  StorageNodeRuntime,
  WorkerNodeRuntime,
  selectConsistentHashNode,
} from "./components.js";
import { TraceRecorder, TopologyGraph } from "./tracer.js";

/** Which micro-probes each stateful node type accepts (POST /api/workspace/probe). */
export const PROBE_ACTIONS = {
  cache: ["flush_cache"],
  queue: ["reclaim_leases"],
  authz: ["revoke_alice", "reseed"],
  database: ["clear_rows", "reseed"],
};

/** Quote a SQLite identifier safely, doubling any embedded double quotes. */
function sqlIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/** Decode a URL path segment without crashing on malformed percent-escapes. */
function safeDecodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

const MAX_LOG_CHUNKS = 100;

/**
 * Live executable workspace backing one user session / canvas.
 * Every node on the canvas maps to a real running toy component + real SQLite DBs.
 */
export class WorkspaceRuntime {
  constructor(graph = { nodes: [], edges: [] }, levelId = "sandbox") {
    this.levelId = levelId;
    this.graph = { nodes: [], edges: [] };
    this.topo = new TopologyGraph(this.graph);
    this.faults = new Map(); // nodeId -> { crashed, latencyMs, pausedMs, dropRate, partitioned }
    this.sqliteNodes = new Map(); // nodeId -> SqliteNodeRuntime
    this.cacheNodes = new Map(); // nodeId -> CacheNodeRuntime
    this.queueNodes = new Map(); // nodeId -> QueueNodeRuntime
    this.storageNodes = new Map(); // nodeId -> StorageNodeRuntime
    this.workerNodes = new Map(); // nodeId -> WorkerNodeRuntime
    this.gwState = new Map(); // nodeId -> { localLeases: Map, rrCursor: 0, waitingRoomCount: 0, loads: Map }
    this.serviceLoads = new Map(); // serviceNodeId -> Map<shardId, loadCount>
    this.authzRevision = 1;
    this.authzCache = new Map(); // `${dbNodeId}:${subject}->${object}` -> { allowed, revision }
    this.traces = [];
    this.fencingCounter = 1;
    this.chatSubscribers = new Map(); // clientId -> [{ conversation_id, seq, body, sender }]
    this.streamSubscribers = new Map(); // runId -> Map<viewerId, chunks[]>
    this.syncGraph(graph, { resetState: true });
  }

  syncGraph(graph, { resetState = false } = {}) {
    const safeNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const safeEdges = Array.isArray(graph?.edges) ? graph.edges : [];
    this.graph = {
      nodes: safeNodes.map((n) => ({
        ...n,
        config: { ...(n.config || {}) },
      })),
      edges: safeEdges.map((e) => ({ ...e })),
    };
    this.topo = new TopologyGraph(this.graph);

    const activeIds = new Set(this.graph.nodes.map((n) => n.id));
    if (resetState) {
      this.closeAllSqlite();
      this.sqliteNodes.clear();
      this.cacheNodes.clear();
      this.queueNodes.clear();
      this.storageNodes.clear();
      this.workerNodes.clear();
      this.gwState.clear();
      this.serviceLoads.clear();
      this.faults.clear();
      this.authzRevision = 1;
      this.authzCache.clear();
      this.fencingCounter = 1;
      this.chatSubscribers.clear();
      this.streamSubscribers.clear();
    } else {
      // Prune removed nodes
      for (const [id, db] of this.sqliteNodes.entries()) {
        if (!activeIds.has(id)) {
          db.close();
          this.sqliteNodes.delete(id);
          this.invalidateDependentCaches(id, { isAuthz: true });
        }
      }
      for (const map of [this.cacheNodes, this.queueNodes, this.storageNodes, this.workerNodes, this.gwState, this.serviceLoads, this.faults]) {
        for (const id of [...map.keys()]) {
          if (!activeIds.has(id)) map.delete(id);
        }
      }
    }

    for (const node of this.graph.nodes) {
      if (!this.faults.has(node.id)) {
        this.faults.set(node.id, {
          crashed: false,
          latencyMs: 0,
          pausedMs: 0,
          dropRate: 0,
          partitioned: false,
        });
      }
      if (node.type === "database" || node.type === "authz") {
        const existing = this.sqliteNodes.get(node.id);
        const schemaSql = node.config.schemaSql || "";
        const seedSql = node.config.seedSql || "";
        if (!existing) {
          this.sqliteNodes.set(node.id, new SqliteNodeRuntime(node.id, node.config));
        } else {
          existing.config = { ...node.config };
          if (node.config.term != null) existing.term = Number(node.config.term);
          if (schemaSql !== existing.lastAppliedSql || seedSql !== existing.lastAppliedSeedSql) {
            const applied = existing.applySchema(schemaSql, seedSql);
            if (applied.ok) {
              this.invalidateDependentCaches(node.id, { isAuthz: node.type === "authz" });
            }
          }
        }
      } else if (node.type === "cache") {
        const existing = this.cacheNodes.get(node.id);
        if (!existing) this.cacheNodes.set(node.id, new CacheNodeRuntime(node.id, node.config));
        else existing.config = { ...node.config };
      } else if (node.type === "queue") {
        const existing = this.queueNodes.get(node.id);
        if (!existing) this.queueNodes.set(node.id, new QueueNodeRuntime(node.id, node.config));
        else existing.config = { ...node.config };
      } else if (node.type === "storage") {
        const existing = this.storageNodes.get(node.id);
        if (!existing) this.storageNodes.set(node.id, new StorageNodeRuntime(node.id, node.config));
        else existing.config = { ...node.config };
      } else if (node.type === "worker") {
        const existing = this.workerNodes.get(node.id);
        if (!existing) {
          const w = new WorkerNodeRuntime(node.id, node.config);
          if (Array.isArray(node.config.seedDocs)) {
            for (const d of node.config.seedDocs) w.indexDoc(d.doc_id, d.title, d.body);
          }
          this.workerNodes.set(node.id, w);
        } else {
          existing.config = { ...node.config };
        }
      } else if (node.type === "gateway") {
        if (!this.gwState.has(node.id)) {
          this.gwState.set(node.id, {
            localLeases: new Map(),
            rrCursor: 0,
            loads: new Map(),
          });
        }
      }
    }
  }

  closeAllSqlite() {
    for (const db of this.sqliteNodes.values()) db.close();
  }

  getFault(nodeId) {
    return (
      this.faults.get(nodeId) || {
        crashed: false,
        latencyMs: 0,
        pausedMs: 0,
        dropRate: 0,
        partitioned: false,
      }
    );
  }

  setFault(nodeId, patch) {
    const cur = this.getFault(nodeId);
    const next = { ...cur, ...patch };
    this.faults.set(nodeId, next);
    return next;
  }

  clearAllFaults() {
    for (const id of this.faults.keys()) {
      this.faults.set(id, {
        crashed: false,
        latencyMs: 0,
        pausedMs: 0,
        dropRate: 0,
        partitioned: false,
      });
    }
  }

  nodeLatency(nodeId, baseMs = 5) {
    const f = this.getFault(nodeId);
    return baseMs + Number(f.latencyMs || 0) + Number(f.pausedMs || 0);
  }

  /**
   * Invalidates cached list views and AuthZ decisions backed by `dbNodeId` whenever
   * the underlying SQLite database mutates outside REST (schema apply, console SQL, probes).
   */
  invalidateDependentCaches(dbNodeId, { isAuthz = false } = {}) {
    const prefix = `list:${dbNodeId}:`;
    for (const cache of this.cacheNodes.values()) {
      for (const key of [...cache.kv.keys()]) {
        if (key.startsWith(prefix)) cache.del(key);
      }
    }
    const node = this.topo.getNode(dbNodeId);
    const db = this.sqliteNodes.get(dbNodeId);
    const touchesAuthz =
      isAuthz ||
      node?.type === "authz" ||
      Boolean(db && db.introspect(0).some((t) => t.name === "authz_tuples"));
    if (touchesAuthz) {
      this.authzRevision += 1;
      const authPrefix = `${dbNodeId}:`;
      for (const key of [...this.authzCache.keys()]) {
        if (key.startsWith(authPrefix)) this.authzCache.delete(key);
      }
    }
  }

  applyNodeSchema(nodeId, schemaSql, seedSql) {
    const node = this.topo.getNode(nodeId);
    if (!node) return { ok: false, error: "Node not found" };
    const preserveExistingSeed = seedSql === undefined && Boolean(node.config.seedSql);
    const effectiveSeed = seedSql === undefined ? node.config.seedSql || "" : seedSql;
    let db = this.sqliteNodes.get(nodeId);
    let created = false;
    if (!db) {
      db = new SqliteNodeRuntime(nodeId, { ...node.config, schemaSql: "", seedSql: "" });
      created = true;
    }
    let res = db.applySchema(schemaSql, effectiveSeed);
    let appliedSeed = effectiveSeed;
    // If the caller omitted seedSql and replaced the schema with different tables,
    // retry with the new schema alone so an obsolete seed for a replaced table doesn't block DDL edits
    // (invalid DDL itself still fails and keeps the previous working DB intact).
    if (!res.ok && preserveExistingSeed) {
      const schemaOnly = db.applySchema(schemaSql, "");
      if (schemaOnly.ok) {
        res = schemaOnly;
        appliedSeed = "";
      }
    }
    if (!res.ok) {
      if (created) db.close();
      return res;
    }
    if (created) this.sqliteNodes.set(nodeId, db);
    node.config.schemaSql = schemaSql;
    if (seedSql !== undefined || appliedSeed !== (node.config.seedSql || "")) {
      node.config.seedSql = appliedSeed;
    }
    this.invalidateDependentCaches(nodeId, { isAuthz: node.type === "authz" });
    return res;
  }

  querySqlite(nodeId, sql) {
    const db = this.sqliteNodes.get(nodeId);
    if (!db) return { ok: false, error: "Node is not a SQLite database" };
    const trimmed = (sql || "").trim();
    const res = db.execRaw(sql);
    if (res.ok && trimmed && !/^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed)) {
      this.invalidateDependentCaches(nodeId);
    }
    return res;
  }

  /**
   * 1-click micro-probe: a real, single-component "tinker" action on this workspace's live state.
   *   cache    -> flush_cache     drop every KV key (the next read is a cold miss / stampede)
   *   queue    -> reclaim_leases  expire every outstanding lease right now
   *   authz    -> revoke_alice    DELETE alice's team membership tuple and bump the revision
   *   database -> clear_rows      empty every user table, keeping the schema
   *   database / authz -> reseed  re-create the database from its schema + seed rows
   * Returns { ok, action, nodeId, badge: { text, tone }, detail } or { ok: false, error }.
   */
  probe(nodeId, action) {
    const node = this.topo.getNode(nodeId);
    if (!node) return { ok: false, error: "Node not found" };
    const done = (text, tone, detail) => ({ ok: true, action, nodeId, badge: { text, tone }, detail });
    const allowed = PROBE_ACTIONS[node.type] || [];
    if (!allowed.includes(action)) {
      return { ok: false, error: allowed.length ? `Probe "${action}" does not apply to a ${node.type} node (try: ${allowed.join(", ")})` : `A ${node.type} node has no probes` };
    }

    if (action === "flush_cache") {
      const cache = this.cacheNodes.get(nodeId);
      if (!cache) return { ok: false, error: "Cache runtime not found" };
      const n = cache.kv.size;
      cache.kv.clear();
      cache.recordOp("FLUSHALL", `${n} key${n === 1 ? "" : "s"} dropped by probe`);
      return done(`FLUSHED ${n}`, "warn", `Dropped ${n} key${n === 1 ? "" : "s"} — the next read is a cold miss.`);
    }
    if (action === "reclaim_leases") {
      const queue = this.queueNodes.get(nodeId);
      if (!queue) return { ok: false, error: "Queue runtime not found" };
      const reclaimed = queue.reclaimExpired(Date.now() + 999999);
      const n = Array.isArray(reclaimed) ? reclaimed.length : Number(reclaimed) || 0;
      return done(`RECLAIMED ${n}`, n ? "warn" : "cached", n ? `${n} expired lease${n === 1 ? "" : "s"} returned to the queue (or the DLQ).` : "No outstanding leases to reclaim.");
    }
    const db = this.sqliteNodes.get(nodeId);
    if (!db) return { ok: false, error: "SQLite runtime not found" };
    if (action === "revoke_alice") {
      const res = db.run("DELETE FROM authz_tuples WHERE subject='user:alice' AND object='team:eng'");
      if (!res.ok) return { ok: false, error: res.error };
      this.authzRevision += 1;
      return done(`REVOKED · rev ${this.authzRevision}`, "warn", res.changes ? `Removed user:alice from team:eng (watermark rev=${this.authzRevision}).` : `No user:alice → team:eng tuple left; revision bumped to ${this.authzRevision}.`);
    }
    if (action === "clear_rows") {
      let rows = 0;
      for (const t of db.introspect(0)) {
        const res = db.run(`DELETE FROM "${t.name.replace(/"/g, '""')}"`);
        if (!res.ok) return { ok: false, error: res.error };
        rows += res.changes;
      }
      this.invalidateDependentCaches(nodeId, { isAuthz: node.type === "authz" });
      return done(`−${rows} row${rows === 1 ? "" : "s"}`, "warn", `Cleared ${rows} row${rows === 1 ? "" : "s"}; the schema is untouched.`);
    }
    // reseed
    const res = db.applySchema(node.config.schemaSql || "", node.config.seedSql || "");
    if (!res.ok) return { ok: false, error: res.error };
    this.invalidateDependentCaches(nodeId, { isAuthz: node.type === "authz" });
    const rows = res.tables.reduce((a, t) => a + t.rowCount, 0);
    return done(`RESEEDED · ${rows} row${rows === 1 ? "" : "s"}`, "ok", `Re-applied the schema${node.config.seedSql ? " and seed rows" : " (this database has no seed rows)"}.`);
  }

  /**
   * Returns complete live state snapshot for all canvas nodes (tables, cache keys, queues, blobs, faults).
   */
  getLiveState() {
    const nodes = {};
    for (const n of this.graph.nodes) {
      const entry = {
        id: n.id,
        type: n.type,
        label: n.label,
        fault: this.getFault(n.id),
      };
      if (this.sqliteNodes.has(n.id)) entry.sqlite = this.sqliteNodes.get(n.id).snapshot();
      if (this.cacheNodes.has(n.id)) entry.cache = this.cacheNodes.get(n.id).snapshot();
      if (this.queueNodes.has(n.id)) entry.queue = this.queueNodes.get(n.id).snapshot();
      if (this.storageNodes.has(n.id)) entry.storage = this.storageNodes.get(n.id).snapshot();
      if (this.workerNodes.has(n.id)) entry.worker = this.workerNodes.get(n.id).snapshot();
      nodes[n.id] = entry;
    }
    return {
      levelId: this.levelId,
      authzRevision: this.authzRevision,
      fencingCounter: this.fencingCounter,
      nodes,
      recentTraces: this.traces.slice(-12),
    };
  }

  /**
   * Helper: find connected downstream nodes of specified types from `nodeId`.
   */
  downstream(nodeId, types = null) {
    return this.topo.outgoing(nodeId, types);
  }

  /**
   * Fire a live request through the user's wired canvas!
   * Follows actual edges from Client -> (Gateway) -> Service -> (Cache/DB/Queue/Storage/Worker/AuthZ).
   */
  sendRequest({
    clientId = null,
    method = "POST",
    path = "/v1/items",
    headers = {},
    body = {},
    query = {},
    simOptions = {},
  } = {}) {
    const clients = this.topo.byType("client");
    const client = (clientId && this.topo.getNode(clientId)) || clients[0] || null;
    const reqMeta = {
      method: method.toUpperCase(),
      path,
      headers: { ...headers },
      body,
      query,
      clientId: client?.id || null,
    };
    const trace = new TraceRecorder(reqMeta);

    if (!client) {
      trace.addViolation("NO_CLIENT", "No Client node on the canvas. Add a Client node and wire it to a Gateway or Service.");
      return this.recordTrace(trace.finish(400, { error: "No Client node on canvas" }));
    }

    if (this.getFault(client.id).crashed) {
      trace.addHop({
        toId: client.id,
        action: "CLIENT_OFFLINE",
        status: "dropped",
        latencyMs: 1,
        detail: `${client.label} is offline / disconnected`,
      });
      return this.recordTrace(trace.finish(503, { error: "Client offline" }));
    }

    // Apply client config headers automatically
    if (client.config.sendIdempotencyKey && !reqMeta.headers["Idempotency-Key"]) {
      reqMeta.headers["Idempotency-Key"] = `idem_${crypto.randomBytes(3).toString("hex")}`;
    }

    trace.addHop({
      toId: client.id,
      action: `${reqMeta.method} ${reqMeta.path}`,
      protocol: "HTTP",
      status: "ok",
      latencyMs: this.nodeLatency(client.id, 2),
      payload: Object.keys(body || {}).length ? body : query,
      detail: `Originating from ${client.label}`,
    });

    // Find next hop from client: Gateway or Service
    const nextHops = this.downstream(client.id, ["gateway", "service"]);
    if (!nextHops.length) {
      trace.addViolation(
        "DISCONNECTED_CLIENT",
        `${client.label} has no outgoing arrow to a Gateway or Service.`
      );
      trace.addHop({
        fromId: client.id,
        toId: client.id,
        action: "NO_ROUTE",
        status: "error",
        latencyMs: 1,
        detail: "Connect Client -> API Gateway or Service",
      });
      return this.recordTrace(trace.finish(502, { error: "No route from client" }));
    }

    let current = nextHops[0];
    // Support routing to specific gateway if requested (e.g., concurrent 2-gateway race)
    if (simOptions.gatewayId) {
      const explicit = nextHops.find((h) => h.node.id === simOptions.gatewayId);
      if (explicit) current = explicit;
    }

    let gatewayNode = null;
    let serviceNode = null;

    if (current.node.type === "gateway") {
      gatewayNode = current.node;
      const gwFault = this.getFault(gatewayNode.id);
      if (gwFault.crashed) {
        trace.addHop({
          fromId: client.id,
          toId: gatewayNode.id,
          edgeId: current.edge.id,
          action: "GATEWAY_DOWN",
          status: "error",
          latencyMs: 5,
          detail: `${gatewayNode.label} is crashed (503)`,
        });
        return this.recordTrace(trace.finish(503, { error: `${gatewayNode.label} unreachable` }));
      }

      trace.addHop({
        fromId: client.id,
        toId: gatewayNode.id,
        edgeId: current.edge.id,
        action: "INGRESS",
        protocol: current.edge.label || "HTTPS",
        status: "ok",
        latencyMs: this.nodeLatency(gatewayNode.id, 3),
        detail: `${gatewayNode.label} accepted request`,
      });

      // Gateway rate limiting (if enabled)
      const rlRes = this.runGatewayRateLimit(gatewayNode, reqMeta, trace, simOptions);
      if (!rlRes.allowed) {
        return this.recordTrace(
          trace.finish(rlRes.status || 429, {
            error: rlRes.error || "Rate limit exceeded",
            retry_after_seconds: rlRes.retryAfter ?? 10,
            remaining: rlRes.remaining ?? 0,
            degraded: rlRes.degraded || false,
          })
        );
      }

      // Gateway virtual waiting room (if flash sale burst)
      if (simOptions.flashSaleRank != null && gatewayNode.config.waitingRoomEnabled) {
        const cap = Number(gatewayNode.config.waitingRoomCapacity || 4);
        if (simOptions.flashSaleRank > cap) {
          trace.addHop({
            fromId: gatewayNode.id,
            toId: gatewayNode.id,
            action: "WAITING_ROOM_SHED",
            status: "warn",
            latencyMs: 2,
            detail: `Queued/shed excess flash-sale request (#${simOptions.flashSaleRank} > cap ${cap}) before hitting DB`,
          });
          return this.recordTrace(
            trace.finish(429, {
              status: "QUEUED_WAITING_ROOM",
              position: simOptions.flashSaleRank - cap,
              shedAtEdge: true,
            })
          );
        }
      }

      // Gateway -> Service
      const svcHops = this.downstream(gatewayNode.id, ["service"]);
      if (!svcHops.length) {
        // Gateway might directly route to Cache (for cache affinity exercise) or Rate Limit standalone
        if (reqMeta.path.startsWith("/v1/check")) {
          return this.recordTrace(
            trace.finish(200, {
              allowed: true,
              remaining: rlRes.remaining,
              mode: gatewayNode.config.rateLimitMode || "none",
              degraded: rlRes.degraded || false,
            })
          );
        }
        trace.addViolation("DISCONNECTED_GATEWAY", `${gatewayNode.label} is not wired to any Service.`);
        return this.recordTrace(trace.finish(502, { error: "Gateway has no upstream Service" }));
      }

      // Pick healthy service (failover if first is crashed)
      let chosenSvc = svcHops.find((h) => !this.getFault(h.node.id).crashed) || svcHops[0];
      serviceNode = chosenSvc.node;
      if (this.getFault(serviceNode.id).crashed) {
        trace.addHop({
          fromId: gatewayNode.id,
          toId: serviceNode.id,
          edgeId: chosenSvc.edge.id,
          action: "UPSTREAM_503",
          status: "error",
          latencyMs: 5,
          detail: `${serviceNode.label} is crashed`,
        });
        return this.recordTrace(trace.finish(503, { error: `${serviceNode.label} is crashed` }));
      }
      trace.addHop({
        fromId: gatewayNode.id,
        toId: serviceNode.id,
        edgeId: chosenSvc.edge.id,
        action: "ROUTE",
        protocol: chosenSvc.edge.label || "HTTP",
        status: "ok",
        latencyMs: this.nodeLatency(serviceNode.id, 4),
        detail: `Routed to ${serviceNode.label}`,
      });
    } else {
      serviceNode = current.node;
      if (this.getFault(serviceNode.id).crashed) {
        trace.addHop({
          fromId: client.id,
          toId: serviceNode.id,
          edgeId: current.edge.id,
          action: "SERVICE_DOWN",
          status: "error",
          latencyMs: 5,
          detail: `${serviceNode.label} is crashed`,
        });
        return this.recordTrace(trace.finish(503, { error: `${serviceNode.label} is crashed` }));
      }
      trace.addHop({
        fromId: client.id,
        toId: serviceNode.id,
        edgeId: current.edge.id,
        action: "REQUEST",
        protocol: current.edge.label || "HTTP",
        status: "ok",
        latencyMs: this.nodeLatency(serviceNode.id, 4),
        detail: `Direct call to ${serviceNode.label}`,
      });
    }

    // Dispatch into Service handler based on role & path
    const result = this.handleServiceRequest(serviceNode, gatewayNode, client, reqMeta, trace, simOptions);
    return this.recordTrace(trace.finish(result.status, result.body));
  }

  recordTrace(tr) {
    this.traces.push(tr);
    if (this.traces.length > 50) this.traces.shift();
    return tr;
  }

  runGatewayRateLimit(gw, req, trace, simOptions) {
    const mode = gw.config.rateLimitMode || "none";
    if (!gw.config.rateLimitEnabled && mode === "none") {
      return { allowed: true, remaining: null };
    }
    const limit = Number(gw.config.limitPerWindow || 5);
    const windowMs = Math.max(1000, Number(gw.config.windowMs || 10000));
    const now = Number.isFinite(Number(simOptions?.now)) ? Number(simOptions.now) : Date.now();
    const key = req.headers["X-API-Key"] || req.body?.key || "key_default";
    const rawCost = req.body?.cost ?? 1;
    const cost = Number(rawCost);
    if (!Number.isFinite(cost) || cost <= 0) {
      return { allowed: false, status: 400, error: "cost must be a positive finite number", remaining: 0, retryAfter: 0 };
    }
    const cacheHops = this.downstream(gw.id, ["cache"]);
    const cacheHop = cacheHops[0] || null;
    const gwMeta = this.gwState.get(gw.id);

    // Local batch lease mode: fetch batches of tokens locally to slash Redis RTTs
    if (mode === "local_batch_lease" && cacheHop) {
      const cacheFault = this.getFault(cacheHop.node.id);
      const leaseEntry = gwMeta.localLeases.get(key);
      const localRem = leaseEntry && leaseEntry.expiresAt > now ? leaseEntry.remaining : 0;
      if (localRem >= cost) {
        gwMeta.localLeases.set(key, { remaining: localRem - cost, expiresAt: leaseEntry.expiresAt });
        trace.addHop({
          fromId: gw.id,
          toId: gw.id,
          action: "LOCAL_LEASE_HIT",
          protocol: "MEM",
          status: "cached",
          latencyMs: 1,
          detail: `Consumed local batch lease (${localRem - cost} left locally, 0 Redis RTT)`,
        });
        return { allowed: true, remaining: localRem - cost, redisHit: false };
      }
      if (!cacheFault.crashed) {
        const cache = this.cacheNodes.get(cacheHop.node.id);
        const batchSize = Math.min(limit, Math.max(4, cost));
        const take = cache.atomicTakeToken(key, limit, batchSize, now);
        trace.addHop({
          fromId: gw.id,
          toId: cacheHop.node.id,
          edgeId: cacheHop.edge.id,
          action: "EVALSHA lease_batch",
          protocol: "REDIS",
          status: take.allowed ? "ok" : "warn",
          latencyMs: this.nodeLatency(cacheHop.node.id, 3),
          detail: take.allowed
            ? `Leased batch of ${batchSize} tokens (global rem=${take.remaining})`
            : `Global bucket exhausted (rem=${take.remaining})`,
        });
        if (take.allowed) {
          gwMeta.localLeases.set(key, { remaining: batchSize - cost, expiresAt: now + windowMs });
          return { allowed: true, remaining: take.remaining + (batchSize - cost), redisHit: true };
        }
        // Fallback single token check if fewer than batchSize remain
        const single = cache.atomicTakeToken(key, limit, cost, now);
        return { allowed: single.allowed, remaining: single.remaining, retryAfter: single.retryAfter, redisHit: true };
      }
    }

    // If cache is wired, check if it's alive
    if (cacheHop) {
      const cacheFault = this.getFault(cacheHop.node.id);
      if (cacheFault.crashed) {
        const policy = gw.config.failPolicy || "error";
        if (policy === "fail_open") {
          trace.addHop({
            fromId: gw.id,
            toId: cacheHop.node.id,
            edgeId: cacheHop.edge.id,
            action: "STORE_DOWN_FAIL_OPEN",
            protocol: "REDIS",
            status: "warn",
            latencyMs: 5,
            detail: `${cacheHop.node.label} unreachable -> FAIL-OPEN (request allowed with degraded header)`,
          });
          return { allowed: true, remaining: null, degraded: true };
        }
        if (policy === "fail_closed") {
          trace.addHop({
            fromId: gw.id,
            toId: cacheHop.node.id,
            edgeId: cacheHop.edge.id,
            action: "STORE_DOWN_FAIL_CLOSED",
            protocol: "REDIS",
            status: "warn",
            latencyMs: 5,
            detail: `${cacheHop.node.label} unreachable -> FAIL-CLOSED (503 protective shed)`,
          });
          return { allowed: false, status: 503, error: "Rate limit store down (fail-closed)", degraded: true };
        }
        trace.addHop({
          fromId: gw.id,
          toId: cacheHop.node.id,
          edgeId: cacheHop.edge.id,
          action: "UNHANDLED_STORE_ERROR",
          protocol: "REDIS",
          status: "error",
          latencyMs: 12,
          detail: `${cacheHop.node.label} unreachable and no failPolicy configured (500 crash!)`,
        });
        trace.addViolation("UNHANDLED_LIMITER_OUTAGE", "Limiter store is down and Gateway has no fail_open/fail_closed policy.");
        return { allowed: false, status: 500, error: "Unhandled Redis connection error" };
      }

      const cache = this.cacheNodes.get(cacheHop.node.id);
      if (mode === "atomic_token_bucket" && cache.config.mode === "redis_lua_limiter") {
        const res = cache.atomicTakeToken(key, limit, cost, now);
        trace.addHop({
          fromId: gw.id,
          toId: cacheHop.node.id,
          edgeId: cacheHop.edge.id,
          action: "EVALSHA token_bucket",
          protocol: "REDIS",
          status: res.allowed ? "ok" : "warn",
          latencyMs: this.nodeLatency(cacheHop.node.id, 3),
          detail: res.allowed
            ? `Atomic Lua ALLOW (remaining=${res.remaining})`
            : `Atomic Lua DENY 429 (remaining=${res.remaining})`,
        });
        return res;
      }

      // Naive check-then-act (vulnerable to concurrent race!)
      const seen = simOptions.concurrentRaceSnapshot ?? cache.peekTokens(key, limit, now);
      if (seen >= cost) {
        const after = cache.decrementTokensUnchecked(key, limit, cost, now);
        trace.addHop({
          fromId: gw.id,
          toId: cacheHop.node.id,
          edgeId: cacheHop.edge.id,
          action: "GET+DECR (NON-ATOMIC)",
          protocol: "REDIS",
          status: after < 0 ? "error" : "ok",
          latencyMs: this.nodeLatency(cacheHop.node.id, 6),
          detail:
            after < 0
              ? `RACE OVERSHOOT! Read ${seen} concurrently, decremented to ${after}`
              : `Non-atomic check allowed (remaining=${after})`,
        });
        if (after < 0) {
          trace.addViolation("RATE_LIMIT_RACE_OVERSHOOT", `Concurrent check-then-act overshot bucket (tokens=${after}).`);
        }
        return { allowed: true, remaining: after };
      }
      const b = cache.getOrRefillBucket(key, limit, now);
      return { allowed: false, remaining: seen, retryAfter: cache.retryAfterSeconds(b, now) };
    }

    // No shared cache wired -> local per-gateway memory counter with window expiry (still breaks across 2 gateways!)
    const localKey = `${gw.id}:${key}`;
    let entry = gwMeta.localLeases.get(localKey);
    if (!entry || entry.expiresAt <= now) {
      entry = { remaining: limit, expiresAt: now + windowMs };
      gwMeta.localLeases.set(localKey, entry);
    }
    if (entry.remaining >= cost) {
      entry.remaining -= cost;
      trace.addHop({
        fromId: gw.id,
        toId: gw.id,
        action: "LOCAL_COUNTER",
        status: "ok",
        latencyMs: 1,
        detail: `In-memory local limit (${entry.remaining} left on ${gw.label} only)`,
      });
      return { allowed: true, remaining: entry.remaining };
    }
    const retryAfter = Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
    return { allowed: false, remaining: entry.remaining, retryAfter };
  }

  /**
   * Core Service request dispatcher. Handles all 12 Basis Vector domains + generic SQLite auto-CRUD!
   */
  handleServiceRequest(svc, gw, client, req, trace, simOptions) {
    const role = svc.config.role || "generic_rest";

    if (role === "job_api" || req.path.startsWith("/v1/jobs")) {
      return this.handleJobScheduler(svc, req, trace, simOptions);
    }
    if (role === "rate_limit_api" || req.path.startsWith("/v1/check")) {
      return this.handleRateLimitEcho(svc, req, trace);
    }
    if (role === "search_coordinator" || req.path.startsWith("/v1/search") || req.path.startsWith("/v1/documents")) {
      return this.handleCorpusSearch(svc, req, trace, simOptions);
    }
    if (role === "chat_server" || req.path.startsWith("/v1/chat")) {
      return this.handleChatDelivery(svc, client, req, trace, simOptions);
    }
    if (role === "pastebin_api" || req.path.startsWith("/v1/docs")) {
      return this.handleVersionedPastebin(svc, req, trace, simOptions);
    }
    if (role === "log_api" || req.path.startsWith("/v1/runs")) {
      return this.handleLiveLogStreamer(svc, gw, client, req, trace, simOptions);
    }
    if (role === "cache_proxy" || (req.path.startsWith("/v1/kv") && !svc.config.quorumWrite && this.levelId !== "22-replicated-kv-store")) {
      return this.handleDistributedCache(svc, gw, req, trace, simOptions);
    }
    if (role === "reservation_api" || req.path.startsWith("/v1/holds")) {
      return this.handleContentionReservations(svc, req, trace, simOptions);
    }
    if (role === "metering_api" || req.path.startsWith("/v1/usage") || req.path.startsWith("/v1/invoices")) {
      return this.handleMeteringPipeline(svc, req, trace, simOptions);
    }
    if (role === "authz_api" || req.path.startsWith("/v1/authz")) {
      return this.handleMultiTenantAuthz(svc, client, req, trace, simOptions);
    }
    if (role === "workflow_api" || req.path.startsWith("/v1/workflows")) {
      return this.handleDurableWorkflows(svc, req, trace, simOptions);
    }
    if (role === "kv_coordinator" || req.path.startsWith("/v1/kv")) {
      return this.handleReplicatedKv(svc, client, req, trace, simOptions);
    }

    return this.handleGenericSqliteRest(svc, req, trace);
  }

  /**
   * Generic REST API that introspects the connected real SQLite database's schema
   * and dynamically serves GET /v1/<table> and POST /v1/<table>!
   */
  handleGenericSqliteRest(svc, req, trace) {
    const dbHops = this.downstream(svc.id, ["database"]);
    const cacheHops = this.downstream(svc.id, ["cache"]);
    if (!dbHops.length) {
      trace.addViolation("NO_DATABASE", `${svc.label} has no outgoing connection to a SQLite Database.`);
      return { status: 500, body: { error: "No database wired to service" } };
    }

    const dbHop = dbHops[0];
    if (this.getFault(dbHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "DB_UNREACHABLE",
        protocol: "SQL",
        status: "error",
        latencyMs: 10,
        detail: `${dbHop.node.label} is crashed`,
      });
      return { status: 503, body: { error: `${dbHop.node.label} is crashed` } };
    }

    if (!["GET", "POST", "PATCH", "DELETE"].includes(req.method)) {
      return { status: 405, body: { ok: false, error: `Method ${req.method} not allowed (use GET, POST, PATCH, or DELETE)` } };
    }

    const db = this.sqliteNodes.get(dbHop.node.id);
    const tables = db.introspect(1);
    const segments = req.path.replace(/^\/v1\/?/, "").split("/");
    const pathTable = safeDecodeSegment(segments[0] || "");
    const table = pathTable ? tables.find((t) => t.name === pathTable) : tables[0];
    if (!table) {
      if (!tables.length) {
        return { status: 400, body: { error: "No tables defined in SQLite schema yet." } };
      }
      return { status: 404, body: { ok: false, error: `Table "${pathTable}" not found in SQLite schema` } };
    }

    const cacheHop = cacheHops[0];
    const cache = cacheHop && !this.getFault(cacheHop.node.id).crashed ? this.cacheNodes.get(cacheHop.node.id) : null;
    const listCacheKey = `list:${dbHop.node.id}:${table.name}`;
    const quotedTable = sqlIdent(table.name);

    if (req.method === "GET") {
      if (cache) {
        const hit = cache.get(listCacheKey);
        if (hit) {
          trace.addHop({
            fromId: svc.id,
            toId: cacheHop.node.id,
            edgeId: cacheHop.edge.id,
            action: `GET ${listCacheKey}`,
            protocol: "REDIS",
            status: "cached",
            latencyMs: this.nodeLatency(cacheHop.node.id, 2),
            detail: `Cache HIT (${hit.value.length} rows)`,
          });
          return { status: 200, body: { table: table.name, cached: true, rows: hit.value } };
        }
        trace.addHop({
          fromId: svc.id,
          toId: cacheHop.node.id,
          edgeId: cacheHop.edge.id,
          action: `GET ${listCacheKey}`,
          protocol: "REDIS",
          status: "warn",
          latencyMs: this.nodeLatency(cacheHop.node.id, 2),
          detail: "Cache MISS -> querying SQLite",
        });
      }

      const sql = `SELECT * FROM ${quotedTable} ORDER BY 1 DESC LIMIT 25`;
      const res = db.all(sql);
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: `SELECT ${table.name}`,
        protocol: "SQL",
        status: res.ok ? "ok" : "error",
        latencyMs: this.nodeLatency(dbHop.node.id, 6),
        sql,
        detail: res.ok ? `Returned ${res.rows.length} rows` : res.error,
      });
      if (res.ok && cache) {
        cache.set(listCacheKey, res.rows);
      }
      return { status: res.ok ? 200 : 500, body: { table: table.name, cached: false, rows: res.rows, error: res.error } };
    }

    // PATCH /v1/<table>/<id> -> UPDATE, DELETE /v1/<table>/<id> -> DELETE (full PK predicate, else rowid)
    if (req.method === "PATCH" || req.method === "DELETE") {
      const pathRowId = safeDecodeSegment(segments[1] || "");
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const pkCols = table.columns.filter((c) => c.pk);
      let whereClause = "";
      let keyValues = [];
      let idSummary = pathRowId;

      if (pkCols.length > 1) {
        // Composite primary key: require every PK column so a single-row operation cannot hit multiple rows
        const missing = [];
        for (let idx = 0; idx < pkCols.length; idx++) {
          const col = pkCols[idx];
          let val = req.query?.[col.name];
          if (val === undefined && Object.prototype.hasOwnProperty.call(body, col.name)) val = body[col.name];
          if (val === undefined && idx === 0 && pathRowId !== "") val = pathRowId;
          if (val === undefined || val === null || val === "") missing.push(col.name);
          else keyValues.push(val);
        }
        if (missing.length) {
          return {
            status: 400,
            body: {
              ok: false,
              error: `${req.method} on composite-key table ${table.name} requires all primary key columns (${pkCols.map((c) => c.name).join(", ")}); missing: ${missing.join(", ")}`,
            },
          };
        }
        whereClause = pkCols.map((c) => `${sqlIdent(c.name)} = ?`).join(" AND ");
        idSummary = Object.fromEntries(pkCols.map((c, i) => [c.name, keyValues[i]]));
      } else {
        const pk = pkCols[0];
        const rowId =
          pathRowId !== ""
            ? pathRowId
            : req.query?.id ?? (pk ? req.query?.[pk.name] : undefined) ?? body?.id ?? (pk ? body?.[pk.name] : undefined);
        if (rowId === undefined || rowId === null || rowId === "") {
          return { status: 400, body: { ok: false, error: `${req.method} needs a row id: /v1/${table.name}/<id>` } };
        }
        const keyCol = pk ? sqlIdent(pk.name) : "rowid";
        whereClause = `${keyCol} = ?`;
        keyValues = [rowId];
        idSummary = rowId;
      }

      const setCols = req.method === "PATCH" ? table.columns.filter((c) => !c.pk && Object.prototype.hasOwnProperty.call(body, c.name)) : [];
      if (req.method === "PATCH" && !setCols.length) {
        return { status: 400, body: { ok: false, error: `PATCH body has no column of ${table.name} to update` } };
      }
      const sql =
        req.method === "DELETE"
          ? `DELETE FROM ${quotedTable} WHERE ${whereClause}`
          : `UPDATE ${quotedTable} SET ${setCols.map((c) => `${sqlIdent(c.name)} = ?`).join(", ")} WHERE ${whereClause}`;
      const values = [...setCols.map((c) => body[c.name]), ...keyValues];
      const res = db.run(sql, values);
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: `${req.method === "DELETE" ? "DELETE" : "UPDATE"} ${table.name}`,
        protocol: "SQL",
        status: !res.ok ? "error" : res.changes ? "ok" : "warn",
        latencyMs: this.nodeLatency(dbHop.node.id, 8),
        sql: `${sql} -- ${JSON.stringify(values)}`,
        detail: !res.ok ? res.error : res.changes ? `${res.changes} row ${req.method === "DELETE" ? "deleted" : "updated"}` : `No matching row in ${table.name}`,
      });
      if (cache && res.ok && res.changes) cache.del(listCacheKey);
      if (!res.ok) return { status: 400, body: { ok: false, error: res.error } };
      if (!res.changes) return { status: 404, body: { ok: false, error: `No matching ${table.name} row found` } };
      return { status: 200, body: { ok: true, table: table.name, id: idSummary, [req.method === "DELETE" ? "deleted" : "updated"]: res.changes } };
    }

    // POST -> insert matching columns from body into the real SQLite table!
    const payload = req.body && typeof req.body === "object" ? req.body : {};
    const validCols = table.columns.filter((c) => Object.prototype.hasOwnProperty.call(payload, c.name));
    const colsToInsert = validCols.length
      ? validCols
      : table.columns.filter((c) => !(c.pk && /INT/i.test(c.type)));

    const colNames = colsToInsert.map((c) => sqlIdent(c.name));
    const placeholders = colsToInsert.map(() => "?");
    const values = colsToInsert.map((c) => {
      if (Object.prototype.hasOwnProperty.call(payload, c.name)) return payload[c.name];
      if (/INT|REAL|NUM/i.test(c.type)) return Math.floor(Math.random() * 100);
      if (c.name.includes("id")) return `${table.name}_${crypto.randomBytes(2).toString("hex")}`;
      return `sample_${c.name}`;
    });

    const sql = `INSERT INTO ${quotedTable} (${colNames.join(", ")}) VALUES (${placeholders.join(", ")})`;
    const res = db.run(sql, values);
    trace.addHop({
      fromId: svc.id,
      toId: dbHop.node.id,
      edgeId: dbHop.edge.id,
      action: `INSERT ${table.name}`,
      protocol: "SQL",
      status: res.ok ? "ok" : "error",
      latencyMs: this.nodeLatency(dbHop.node.id, 8),
      sql: `${sql} -- ${JSON.stringify(values)}`,
      detail: res.ok ? `Inserted row (rowid=${res.lastInsertRowid})` : res.error,
    });
    if (cache && res.ok) cache.del(listCacheKey);

    return {
      status: res.ok ? 201 : 400,
      body: res.ok
        ? { ok: true, table: table.name, rowid: res.lastInsertRowid, inserted: Object.fromEntries(colsToInsert.map((c, i) => [c.name, values[i]])) }
        : { ok: false, error: res.error },
    };
  }

  /* =========================================================================
   * B01 · 07 Job Scheduler
   * ========================================================================= */
  handleJobScheduler(svc, req, trace, simOptions) {
    const dbHop = this.downstream(svc.id, ["database"])[0];
    const queueHop = this.downstream(svc.id, ["queue"])[0];
    const db = dbHop ? this.sqliteNodes.get(dbHop.node.id) : null;

    if (!db) {
      trace.addViolation("NO_JOB_DB", "Job API needs a wired SQLite Database to persist jobs.");
      return { status: 500, body: { error: "No database wired" } };
    }
    if (this.getFault(dbHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "DB_UNREACHABLE",
        protocol: "SQL",
        status: "error",
        latencyMs: 10,
        detail: `${dbHop.node.label} is crashed`,
      });
      return { status: 503, body: { ok: false, error: `${dbHop.node.label} is crashed` } };
    }

    const jobId = req.body.job_id || `job_${crypto.randomBytes(3).toString("hex")}`;
    const tenantId = req.body.tenant_id || "team_alpha";
    const jobType = req.body.type || "resize-images";
    const idemKey = req.headers["Idempotency-Key"] || req.body.idempotency_key || jobId;
    const poison = Boolean(req.body.poison);

    // Check idempotency if enabled
    if (svc.config.idempotencyEnabled) {
      const existing = db.get("SELECT * FROM jobs WHERE idempotency_key = ?", [idemKey]);
      if (existing.ok && existing.row) {
        trace.addHop({
          fromId: svc.id,
          toId: dbHop.node.id,
          edgeId: dbHop.edge.id,
          action: "IDEMPOTENT_HIT",
          protocol: "SQL",
          status: "cached",
          latencyMs: 3,
          sql: `SELECT * FROM jobs WHERE idempotency_key = '${idemKey}'`,
          detail: `Returned existing job ${existing.row.id}`,
        });
        return { status: 200, body: { job_id: existing.row.id, status: existing.row.status, deduplicated: true } };
      }
    }

    const insertSql =
      "INSERT INTO jobs (id, tenant_id, type, payload, status, attempts, idempotency_key) VALUES (?, ?, ?, ?, 'QUEUED', 0, ?)";
    const ins = db.run(insertSql, [jobId, tenantId, jobType, JSON.stringify(req.body.payload || { poison }), idemKey]);
    trace.addHop({
      fromId: svc.id,
      toId: dbHop.node.id,
      edgeId: dbHop.edge.id,
      action: "PERSIST_JOB",
      protocol: "SQL",
      status: ins.ok ? "ok" : "error",
      latencyMs: this.nodeLatency(dbHop.node.id, 6),
      sql: insertSql,
      detail: ins.ok ? `Saved ${jobId} (tenant=${tenantId})` : ins.error,
    });
    if (!ins.ok) {
      const isConflict = /UNIQUE|PRIMARY KEY/i.test(ins.error || "");
      return { status: isConflict ? 409 : 400, body: { ok: false, error: ins.error, job_id: jobId } };
    }

    if (queueHop && !this.getFault(queueHop.node.id).crashed) {
      const q = this.queueNodes.get(queueHop.node.id);
      q.enqueue({ id: jobId, tenantId, payload: { type: jobType, poison }, dedupKey: idemKey });
      trace.addHop({
        fromId: svc.id,
        toId: queueHop.node.id,
        edgeId: queueHop.edge.id,
        action: "ENQUEUE",
        protocol: "QUEUE",
        status: "ok",
        latencyMs: this.nodeLatency(queueHop.node.id, 3),
        detail: `Queued in ${queueHop.node.label} (mode=${q.config.mode || "fifo"})`,
      });
      if (!simOptions.deferExecution) {
        this.drainJobQueue(queueHop.node, db, trace, simOptions);
      }
    } else {
      // Direct worker fallback if no queue wired
      const directWorkers = this.downstream(svc.id, ["worker"]);
      if (directWorkers.length && !simOptions.deferExecution) {
        const wHop = directWorkers[0];
        if (!this.getFault(wHop.node.id).crashed) {
          db.run("UPDATE jobs SET status = 'DONE', attempts = 1, lease_owner = ? WHERE id = ?", [wHop.node.id, jobId]);
          this.workerNodes.get(wHop.node.id).processedCount += 1;
          trace.addHop({
            fromId: svc.id,
            toId: wHop.node.id,
            edgeId: wHop.edge.id,
            action: "SYNC_EXEC",
            protocol: "RPC",
            status: "ok",
            latencyMs: this.nodeLatency(wHop.node.id, 12),
            detail: `Executed ${jobId} directly on ${wHop.node.label}`,
          });
        }
      }
    }

    const row = db.get("SELECT * FROM jobs WHERE id = ?", [jobId]).row;
    return { status: 202, body: { job_id: jobId, status: row?.status || "QUEUED", job: row } };
  }

  drainJobQueue(queueNode, db, trace, simOptions = {}) {
    const q = this.queueNodes.get(queueNode.id);
    const workerHops = this.downstream(queueNode.id, ["worker"]);
    const executionOrder = [];
    if (!q || !workerHops.length) return executionOrder;

    const maxTicks = simOptions.maxTicks || 30;
    let simNow = Date.now();
    for (let tick = 0; tick < maxTicks; tick++) {
      const healthyWorkers = workerHops.filter((h) => !this.getFault(h.node.id).crashed);
      if (!healthyWorkers.length) break;

      const wHop = healthyWorkers[tick % healthyWorkers.length];
      const item = q.dequeue(wHop.node.id, simNow);
      if (!item) {
        // Advance clock to trigger lease expiry if there are leased items from a crashed worker
        const hasLeased = q.items.some((i) => i.status === "LEASED");
        if (hasLeased && Number(q.config.leaseTimeoutMs || 0) > 0 && wHop.node.config.heartbeatEnabled) {
          simNow += Number(q.config.leaseTimeoutMs) + 100;
          continue;
        }
        break;
      }

      const w = this.workerNodes.get(wHop.node.id);
      db.run("UPDATE jobs SET status = 'RUNNING', attempts = ?, lease_owner = ? WHERE id = ?", [
        item.attempts,
        wHop.node.id,
        item.id,
      ]);

      // Simulate worker crash mid-job if requested!
      if (simOptions.crashWorkerId === wHop.node.id && item.attempts === 1) {
        this.setFault(wHop.node.id, { crashed: true });
        trace.addHop({
          fromId: queueNode.id,
          toId: wHop.node.id,
          edgeId: wHop.edge.id,
          action: "WORKER_CRASH_MID_JOB",
          protocol: "WORKER",
          status: "error",
          latencyMs: 15,
          detail: `${wHop.node.label} CRASHED mid-job on ${item.id}!`,
        });
        if (Number(q.config.leaseTimeoutMs || 0) > 0 && healthyWorkers.length > 1) {
          simNow += Number(q.config.leaseTimeoutMs) + 200;
          continue;
        } else {
          // Job remains stuck!
          trace.addViolation("STUCK_JOB", `${item.id} stuck in RUNNING after worker crash (no lease expiry or backup worker).`);
          break;
        }
      }

      if (item.payload?.poison) {
        const nack = q.nack(item, "poison_payload");
        if (nack.dlq) {
          db.run("UPDATE jobs SET status = 'DLQ', attempts = ? WHERE id = ?", [item.attempts, item.id]);
          db.run("INSERT INTO dlq_jobs (job_id, reason) VALUES (?, ?)", [item.id, "max_attempts_exceeded"]);
          trace.addHop({
            fromId: queueNode.id,
            toId: wHop.node.id,
            edgeId: wHop.edge.id,
            action: "MOVE_TO_DLQ",
            protocol: "QUEUE",
            status: "warn",
            latencyMs: 4,
            detail: `${item.id} exhausted ${item.attempts} attempts -> moved to DLQ`,
          });
        } else {
          db.run("UPDATE jobs SET status = 'QUEUED', attempts = ? WHERE id = ?", [item.attempts, item.id]);
        }
        continue;
      }

      q.ack(item);
      w.processedCount += 1;
      db.run("UPDATE jobs SET status = 'DONE', attempts = ?, lease_owner = ? WHERE id = ?", [
        item.attempts,
        wHop.node.id,
        item.id,
      ]);
      executionOrder.push({ jobId: item.id, tenantId: item.tenantId, workerId: wHop.node.id });
      trace.addHop({
        fromId: queueNode.id,
        toId: wHop.node.id,
        edgeId: wHop.edge.id,
        action: "JOB_DONE",
        protocol: "WORKER",
        status: "ok",
        latencyMs: this.nodeLatency(wHop.node.id, 8),
        detail: `${wHop.node.label} finished ${item.id} (tenant=${item.tenantId})`,
      });
    }
    return executionOrder;
  }

  /* =========================================================================
   * B02 · 08 Rate Limiter
   * ========================================================================= */
  handleRateLimitEcho(svc, req, trace) {
    const dbHop = this.downstream(svc.id, ["database"])[0];
    if (dbHop && !this.getFault(dbHop.node.id).crashed) {
      const db = this.sqliteNodes.get(dbHop.node.id);
      db.run("INSERT INTO request_log (client_key, allowed, remaining, mode) VALUES (?, 1, ?, ?)", [
        req.headers["X-API-Key"] || "key_default",
        0,
        "allowed",
      ]);
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "LOG_REQUEST",
        protocol: "SQL",
        status: "ok",
        latencyMs: 3,
        sql: "INSERT INTO request_log ...",
        detail: "Recorded allowed API call in SQLite",
      });
    }
    return { status: 200, body: { ok: true, allowed: true, resource: req.path } };
  }

  /* =========================================================================
   * B03 · 10 Corpus Search
   * ========================================================================= */
  handleCorpusSearch(svc, req, trace) {
    const dbHop = this.downstream(svc.id, ["database"])[0];
    const queueHop = this.downstream(svc.id, ["queue"])[0];
    const shardHops = this.downstream(svc.id, ["worker"]).filter((h) => h.node.config.role === "search_shard");
    const db = dbHop ? this.sqliteNodes.get(dbHop.node.id) : null;

    if (req.method === "PUT" || req.method === "POST") {
      const docId = req.body.doc_id || `doc_${crypto.randomBytes(2).toString("hex")}`;
      const title = req.body.title || "Distributed Systems Notes";
      const body = req.body.body || "Scatter gather search shards with hedged tail latency control.";

      if (db && !this.getFault(dbHop.node.id).crashed) {
        db.run("INSERT OR REPLACE INTO documents (doc_id, title, body) VALUES (?, ?, ?)", [docId, title, body]);
        trace.addHop({
          fromId: svc.id,
          toId: dbHop.node.id,
          edgeId: dbHop.edge.id,
          action: "UPSERT_DOC",
          protocol: "SQL",
          status: "ok",
          latencyMs: 5,
          sql: "INSERT OR REPLACE INTO documents ...",
          detail: `Stored ${docId} in canonical SQLite`,
        });
      }

      // Async indexing via Queue -> Workers, or direct to shards
      let targetShards = shardHops;
      if (queueHop && !this.getFault(queueHop.node.id).crashed) {
        const q = this.queueNodes.get(queueHop.node.id);
        q.enqueue({ id: docId, payload: { docId, title, body } });
        trace.addHop({
          fromId: svc.id,
          toId: queueHop.node.id,
          edgeId: queueHop.edge.id,
          action: "PUBLISH_INDEX_EVENT",
          protocol: "QUEUE",
          status: "ok",
          latencyMs: 3,
          detail: `Published ${docId} to near-real-time indexing stream`,
        });
        const queueWorkers = this.downstream(queueHop.node.id, ["worker"]);
        if (queueWorkers.length) targetShards = [...new Set([...targetShards, ...queueWorkers])];
      }

      let indexedCount = 0;
      for (const sh of targetShards) {
        if (this.getFault(sh.node.id).crashed) continue;
        this.workerNodes.get(sh.node.id).indexDoc(docId, title, body);
        indexedCount += 1;
        trace.addHop({
          fromId: queueHop ? queueHop.node.id : svc.id,
          toId: sh.node.id,
          edgeId: sh.edge.id,
          action: "INDEX_SHARD",
          protocol: "RPC",
          status: "ok",
          latencyMs: 4,
          detail: `Indexed ${docId} on ${sh.node.label}`,
        });
      }

      return { status: 201, body: { doc_id: docId, indexed_shards: indexedCount, async_indexed: Boolean(queueHop) } };
    }

    // GET /v1/search?q=...
    const qStr = req.query.q || req.body?.q || "raft";
    const k = Number(req.query.k || 5);
    if (!shardHops.length) {
      // Fallback: full table scan on SQLite if no search shards wired
      if (!db) return { status: 500, body: { error: "No search shards or DB wired" } };
      const res = db.all("SELECT doc_id, title, substr(body,1,90) AS snippet FROM documents WHERE title LIKE ? OR body LIKE ? LIMIT ?", [
        `%${qStr}%`,
        `%${qStr}%`,
        k,
      ]);
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "FULL_SCAN_SQLITE",
        protocol: "SQL",
        status: "warn",
        latencyMs: 280,
        detail: `Slow full-table scan (280ms) — wire search_shard workers for scatter-gather!`,
      });
      return { status: 200, body: { query: qStr, results: res.rows, shard_latency_ms: 280, degraded: false } };
    }

    // Group shards by logical shardId so replica shards can serve hedged/failover requests!
    const groups = new Map();
    for (const h of shardHops) {
      const sid = h.node.config.shardId || h.node.id;
      if (!groups.has(sid)) groups.set(sid, []);
      groups.get(sid).push(h);
    }

    const merged = [];
    let maxShardLatency = 0;
    let hedgedSaved = false;
    let degraded = false;
    let failedGroups = 0;

    for (const [sid, replicas] of groups.entries()) {
      const primary = replicas[0];
      const backup = replicas[1] || null;
      const pFault = this.getFault(primary.node.id);
      const pLat = this.nodeLatency(primary.node.id, 18);

      if (pFault.crashed) {
        if (backup && !this.getFault(backup.node.id).crashed) {
          const bLat = this.nodeLatency(backup.node.id, 22);
          maxShardLatency = Math.max(maxShardLatency, bLat);
          const hits = this.workerNodes.get(backup.node.id).search(qStr, k);
          merged.push(...hits);
          trace.addHop({
            fromId: svc.id,
            toId: backup.node.id,
            edgeId: backup.edge.id,
            action: "FAILOVER_REPLICA",
            protocol: "RPC",
            status: "warn",
            latencyMs: bLat,
            detail: `${primary.node.label} crashed -> failed over to ${backup.node.label} (${hits.length} hits)`,
          });
          continue;
        }
        failedGroups += 1;
        degraded = true;
        trace.addHop({
          fromId: svc.id,
          toId: primary.node.id,
          edgeId: primary.edge.id,
          action: "SHARD_DOWN",
          protocol: "RPC",
          status: "error",
          latencyMs: 12,
          detail: `${primary.node.label} is crashed`,
        });
        continue;
      }

      // Hedged request triggers if primary latency > hedgeDelayMs and a healthy backup replica exists
      const hedgeDelay = Number(svc.config.hedgeDelayMs || 60);
      if (svc.config.hedgedRequestsEnabled && pLat > hedgeDelay && backup && !this.getFault(backup.node.id).crashed) {
        const bLat = hedgeDelay + this.nodeLatency(backup.node.id, 20);
        if (bLat < pLat) {
          hedgedSaved = true;
          maxShardLatency = Math.max(maxShardLatency, bLat);
          const hits = this.workerNodes.get(backup.node.id).search(qStr, k);
          merged.push(...hits);
          trace.addHop({
            fromId: svc.id,
            toId: backup.node.id,
            edgeId: backup.edge.id,
            action: "HEDGED_WINNER",
            protocol: "RPC",
            status: "cached",
            latencyMs: bLat,
            detail: `${primary.node.label} stalled (${pLat}ms) -> hedged to ${backup.node.label} won in ${bLat}ms!`,
          });
          continue;
        }
      }

      maxShardLatency = Math.max(maxShardLatency, pLat);
      const hits = this.workerNodes.get(primary.node.id).search(qStr, k);
      merged.push(...hits);
      trace.addHop({
        fromId: svc.id,
        toId: primary.node.id,
        edgeId: primary.edge.id,
        action: `SCATTER_${sid.toUpperCase()}`,
        protocol: "RPC",
        status: pLat > 200 ? "warn" : "ok",
        latencyMs: pLat,
        detail: `${primary.node.label} returned ${hits.length} hits in ${pLat}ms`,
      });
    }

    if (failedGroups > 0 && !svc.config.allowPartialResults && merged.length === 0) {
      return { status: 503, body: { error: "Search shard unavailable", degraded: true } };
    }

    // Deduplicate and rank merged results
    const byDoc = new Map();
    for (const r of merged) {
      if (!byDoc.has(r.doc_id) || byDoc.get(r.doc_id).score < r.score) byDoc.set(r.doc_id, r);
    }
    const ranked = [...byDoc.values()].sort((a, b) => b.score - a.score).slice(0, k);

    return {
      status: failedGroups > 0 && !svc.config.allowPartialResults ? 503 : 200,
      body: {
        query: qStr,
        results: ranked,
        max_shard_latency_ms: maxShardLatency,
        hedged_saved: hedgedSaved,
        degraded,
      },
    };
  }

  /* =========================================================================
   * B04 · 11 Chat Delivery
   * ========================================================================= */
  handleChatDelivery(svc, client, req, trace) {
    const dbHop = this.downstream(svc.id, ["database"])[0];
    const cacheHop = this.downstream(svc.id, ["cache", "queue"])[0];
    const db = dbHop ? this.sqliteNodes.get(dbHop.node.id) : null;
    if (!db) return { status: 500, body: { error: "No message DB wired" } };
    if (this.getFault(dbHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "DB_UNREACHABLE",
        protocol: "SQL",
        status: "error",
        latencyMs: 10,
        detail: `${dbHop.node.label} is crashed`,
      });
      return { status: 503, body: { ok: false, ack: false, error: `${dbHop.node.label} is crashed` } };
    }

    // Sync / gap catchup: GET /v1/chat/sync?conversation_id=c1&after_seq=2
    if (req.method === "GET" || req.path.includes("/sync")) {
      const convId = req.query.conversation_id || req.body?.conversation_id || "conv_1";
      const afterSeq = Number(req.query.after_seq ?? req.body?.after_seq ?? 0);
      if (!client.config.gapCatchupOnReconnect && req.query.reconnect === "true") {
        trace.addViolation("CHAT_GAP_LOST", "Client reconnected without gapCatchupOnReconnect — missed messages while offline!");
        return { status: 200, body: { conversation_id: convId, messages: [], gap_missed: true } };
      }
      const res = db.all(
        "SELECT conversation_id, seq, client_msg_id, sender, body FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC",
        [convId, afterSeq]
      );
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "SYNC_CATCHUP",
        protocol: "SQL",
        status: res.ok ? "ok" : "error",
        latencyMs: 5,
        sql: `SELECT * FROM messages WHERE conversation_id='${convId}' AND seq > ${afterSeq} ORDER BY seq`,
        detail: res.ok ? `Replayed ${res.rows.length} missed messages from store-as-truth` : res.error,
      });
      if (!res.ok) return { status: 500, body: { ok: false, error: res.error } };
      return { status: 200, body: { conversation_id: convId, messages: res.rows } };
    }

    // Send message: POST /v1/chat/messages
    const convId = req.body.conversation_id || "conv_1";
    const clientMsgId = req.body.client_msg_id || `cmsg_${crypto.randomBytes(3).toString("hex")}`;
    const sender = req.body.sender || client.label || "alice";
    const msgBody = req.body.body || "Hello from live system design!";

    if (svc.config.idempotencyEnabled) {
      const existing = db.get("SELECT * FROM messages WHERE client_msg_id = ?", [clientMsgId]);
      if (existing.ok && existing.row) {
        trace.addHop({
          fromId: svc.id,
          toId: dbHop.node.id,
          edgeId: dbHop.edge.id,
          action: "DEDUP_ACK",
          protocol: "SQL",
          status: "cached",
          latencyMs: 3,
          sql: `SELECT * FROM messages WHERE client_msg_id = '${clientMsgId}'`,
          detail: `Idempotent retry -> returned existing seq=${existing.row.seq}`,
        });
        return { status: 200, body: { ack: true, deduplicated: true, seq: existing.row.seq, message: existing.row } };
      }
    }

    // Assign strictly monotonic per-conversation sequence number
    const maxRow = db.get("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE conversation_id = ?", [convId]);
    if (!maxRow.ok) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "PERSIST_FAILED",
        protocol: "SQL",
        status: "error",
        latencyMs: this.nodeLatency(dbHop.node.id, 6),
        detail: maxRow.error,
      });
      return { status: 500, body: { ok: false, ack: false, error: maxRow.error } };
    }
    const nextSeq = Number(maxRow.row?.max_seq || 0) + 1;
    const insertSql =
      "INSERT INTO messages (conversation_id, seq, client_msg_id, sender, body) VALUES (?, ?, ?, ?, ?)";
    const ins = db.run(insertSql, [convId, nextSeq, clientMsgId, sender, msgBody]);

    trace.addHop({
      fromId: svc.id,
      toId: dbHop.node.id,
      edgeId: dbHop.edge.id,
      action: `PERSIST_SEQ_${nextSeq}`,
      protocol: "SQL",
      status: ins.ok ? "ok" : "error",
      latencyMs: this.nodeLatency(dbHop.node.id, 6),
      sql: insertSql,
      detail: ins.ok ? `Committed ${convId}#seq=${nextSeq}` : ins.error,
    });
    if (!ins.ok) {
      const isConflict = /UNIQUE|PRIMARY KEY/i.test(ins.error || "");
      return { status: isConflict ? 409 : 500, body: { ok: false, ack: false, error: ins.error } };
    }

    if (cacheHop && !this.getFault(cacheHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: cacheHop.node.id,
        edgeId: cacheHop.edge.id,
        action: "FANOUT_PUSH",
        protocol: "WS/PUBSUB",
        status: "ok",
        latencyMs: 3,
        detail: `Pushed seq=${nextSeq} to connected socket gateways`,
      });
    }

    return {
      status: 201,
      body: { ack: true, deduplicated: false, conversation_id: convId, seq: nextSeq, client_msg_id: clientMsgId },
    };
  }

  /* =========================================================================
   * B05 · 12 Versioned Pastebin
   * ========================================================================= */
  handleVersionedPastebin(svc, req, trace) {
    const dbHop = this.downstream(svc.id, ["database"])[0];
    const storageHop = this.downstream(svc.id, ["storage"])[0];
    const db = dbHop ? this.sqliteNodes.get(dbHop.node.id) : null;
    const storage = storageHop && !this.getFault(storageHop.node.id).crashed ? this.storageNodes.get(storageHop.node.id) : null;
    if (!db) return { status: 500, body: { error: "No metadata DB wired" } };
    if (this.getFault(dbHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "DB_UNREACHABLE",
        protocol: "SQL",
        status: "error",
        latencyMs: 10,
        detail: `${dbHop.node.label} is crashed`,
      });
      return { status: 503, body: { error: `${dbHop.node.label} is crashed` } };
    }

    const docId = req.body.doc_id || req.query.doc_id || "doc_spec";

    if (req.method === "GET") {
      const ver = req.query.version
        ? db.get("SELECT * FROM doc_versions WHERE doc_id = ? AND version = ?", [docId, Number(req.query.version)])
        : db.get("SELECT * FROM doc_versions WHERE doc_id = ? ORDER BY version DESC LIMIT 1", [docId]);
      if (!ver.ok) return { status: 500, body: { error: ver.error } };
      if (!ver.row) return { status: 404, body: { error: "Document not found" } };
      let content = ver.row.inline_body;
      if (ver.row.storage_mode === "blob") {
        if (!storage) {
          trace.addHop({
            fromId: svc.id,
            toId: storageHop ? storageHop.node.id : svc.id,
            edgeId: storageHop?.edge?.id,
            action: "BLOB_STORE_DOWN",
            protocol: "S3",
            status: "error",
            latencyMs: 8,
            detail: storageHop ? `${storageHop.node.label} is unavailable` : "Object storage not wired",
          });
          return { status: 503, body: { error: "Object storage unavailable for blob content", blob_key: ver.row.blob_key } };
        }
        const blob = storage.get(ver.row.blob_key);
        if (!blob) {
          trace.addHop({
            fromId: svc.id,
            toId: storageHop.node.id,
            edgeId: storageHop.edge.id,
            action: "BLOB_NOT_FOUND",
            protocol: "S3",
            status: "error",
            latencyMs: 8,
            detail: `Blob ${ver.row.blob_key} missing in ${storageHop.node.label}`,
          });
          return { status: 404, body: { error: `Blob ${ver.row.blob_key} not found in object storage`, blob_key: ver.row.blob_key } };
        }
        content = blob.content;
        trace.addHop({
          fromId: svc.id,
          toId: storageHop.node.id,
          edgeId: storageHop.edge.id,
          action: "FETCH_BLOB",
          protocol: "S3",
          status: "ok",
          latencyMs: 8,
          detail: `Loaded ${ver.row.blob_key} (${ver.row.size_bytes} B)`,
        });
      }
      return { status: 200, body: { ...ver.row, content } };
    }

    // POST save new version (or revert)
    const content = String(req.body.content || "System design specification text");
    const sizeBytes = Number(req.body.simulated_bytes || Buffer.byteLength(content, "utf8"));
    const expectedVersion = req.body.expected_version != null ? Number(req.body.expected_version) : null;
    const commitMsg = req.body.commit_message || "Save revision";

    const docRow = db.get("SELECT * FROM docs WHERE doc_id = ?", [docId]).row;
    const currentVersion = docRow ? Number(docRow.head_version) : 0;

    if (expectedVersion != null && expectedVersion !== currentVersion) {
      if (svc.config.optimisticCasEnabled) {
        trace.addHop({
          fromId: svc.id,
          toId: dbHop.node.id,
          edgeId: dbHop.edge.id,
          action: "CAS_CONFLICT_409",
          protocol: "SQL",
          status: "warn",
          latencyMs: 4,
          detail: `Optimistic CAS rejected: expected v${expectedVersion}, head is v${currentVersion}`,
        });
        return {
          status: 409,
          body: { error: "Version conflict (CAS)", expected_version: expectedVersion, current_version: currentVersion },
        };
      }
      trace.addViolation("SILENT_OVERWRITE", `Overwrote v${currentVersion} without checking expected_version=${expectedVersion}!`);
    }

    const nextVersion = currentVersion + 1;
    const threshold = Number(svc.config.inlineThresholdBytes || 32768);
    let storageMode = "inline";
    let inlineBody = content;
    let blobKey = null;
    let blobSha = null;
    let deduplicated = false;

    if (sizeBytes > threshold && storage) {
      const putRes = storage.put(content, sizeBytes);
      storageMode = "blob";
      inlineBody = null;
      blobKey = putRes.key;
      blobSha = putRes.sha256;
      deduplicated = putRes.deduplicated;
      trace.addHop({
        fromId: svc.id,
        toId: storageHop.node.id,
        edgeId: storageHop.edge.id,
        action: deduplicated ? "CAS_BLOB_DEDUP" : "UPLOAD_BLOB",
        protocol: "S3/CAS",
        status: deduplicated ? "cached" : "ok",
        latencyMs: this.nodeLatency(storageHop.node.id, 9),
        detail: `${sizeBytes} B > ${threshold} B threshold -> ${blobKey}${deduplicated ? " (deduped!)" : ""}`,
      });
    } else if (sizeBytes > threshold && !storage) {
      trace.addViolation("DB_BLOB_BLOAT", `Stored ${sizeBytes} B inline in SQLite! Wire an Object Storage node to offload >${threshold} B payloads.`);
    }

    const verSql =
      "INSERT INTO doc_versions (doc_id, version, storage_mode, size_bytes, inline_body, blob_key, blob_sha256, commit_msg) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
    db.run("BEGIN");
    const docRes = db.run("INSERT OR REPLACE INTO docs (doc_id, head_version, title) VALUES (?, ?, ?)", [docId, nextVersion, req.body.title || docId]);
    const verRes = docRes.ok
      ? db.run(verSql, [docId, nextVersion, storageMode, sizeBytes, inlineBody, blobKey, blobSha, commitMsg])
      : { ok: false, error: docRes.error };
    if (!docRes.ok || !verRes.ok) {
      db.run("ROLLBACK");
      const errMsg = verRes.error || docRes.error || "Failed to commit document version";
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: `COMMIT_ROLLBACK_V${nextVersion}`,
        protocol: "SQL",
        status: "error",
        latencyMs: this.nodeLatency(dbHop.node.id, 6),
        sql: verSql,
        detail: errMsg,
      });
      return { status: 500, body: { ok: false, error: errMsg } };
    }
    db.run("COMMIT");

    trace.addHop({
      fromId: svc.id,
      toId: dbHop.node.id,
      edgeId: dbHop.edge.id,
      action: `COMMIT_V${nextVersion}`,
      protocol: "SQL",
      status: storageMode === "inline" && sizeBytes > threshold ? "warn" : "ok",
      latencyMs: this.nodeLatency(dbHop.node.id, 6),
      sql: verSql,
      detail: `Committed ${docId}@v${nextVersion} (${storageMode}, ${sizeBytes} B)`,
    });

    return {
      status: 201,
      body: {
        doc_id: docId,
        version: nextVersion,
        storage_mode: storageMode,
        size_bytes: sizeBytes,
        blob_key: blobKey,
        blob_sha256: blobSha,
        deduplicated,
      },
    };
  }

  /* =========================================================================
   * B06 · 13 Live Log Streamer
   * ========================================================================= */
  handleLiveLogStreamer(svc, gw, client, req, trace, simOptions) {
    const dbHop = this.downstream(svc.id, ["database"])[0];
    const streamHop = this.downstream(svc.id, ["cache", "queue"])[0];
    const workerHop = this.downstream(svc.id, ["worker"])[0];
    const db = dbHop ? this.sqliteNodes.get(dbHop.node.id) : null;
    if (!db) return { status: 500, body: { error: "No runs DB wired" } };
    if (this.getFault(dbHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "DB_UNREACHABLE",
        protocol: "SQL",
        status: "error",
        latencyMs: 10,
        detail: `${dbHop.node.label} is crashed`,
      });
      return { status: 503, body: { error: `${dbHop.node.label} is crashed` } };
    }

    // Cancel run
    if (req.path.includes("/cancel")) {
      const runId = req.body.run_id || req.path.split("/")[3];
      const existing = db.get("SELECT * FROM runs WHERE run_id = ?", [runId]).row;
      if (!existing) {
        return { status: 404, body: { error: `Run ${runId} not found`, run_id: runId } };
      }
      if (existing.status === "SUCCEEDED" || existing.status === "FAILED" || existing.status === "CANCELLED") {
        trace.addHop({
          fromId: svc.id,
          toId: dbHop.node.id,
          edgeId: dbHop.edge.id,
          action: "CANCEL_REJECT_TERMINAL",
          protocol: "SQL",
          status: "warn",
          latencyMs: 3,
          detail: `Run ${runId} is already terminal (${existing.status})`,
        });
        return {
          status: 409,
          body: {
            error: `Cannot cancel run in terminal state ${existing.status}`,
            run_id: runId,
            status: existing.status,
            cancel_requested: Boolean(existing.cancel_requested),
          },
        };
      }
      db.run("UPDATE runs SET cancel_requested = 1, status = 'CANCELLING' WHERE run_id = ?", [runId]);
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "SET_CANCEL_FLAG",
        protocol: "SQL",
        status: "warn",
        latencyMs: 3,
        sql: `UPDATE runs SET cancel_requested = 1 WHERE run_id = '${runId}'`,
        detail: `Requested active cancellation of ${runId}`,
      });
      const activeCancel = Boolean(workerHop?.node.config.activeCancelCheck);
      if (activeCancel) {
        db.run("UPDATE runs SET status = 'CANCELLED' WHERE run_id = ?", [runId]);
      }
      return { status: 200, body: { run_id: runId, cancel_requested: true, worker_aborted: activeCancel } };
    }

    // Resume / attach SSE stream: GET /v1/runs/:id/stream
    if (req.method === "GET" && req.path.includes("/stream")) {
      const runId = req.query.run_id || req.path.split("/")[3];
      const lastEventId = Number(req.headers["Last-Event-ID"] || req.query.last_event_id || 0);
      const isStreamBuffer =
        streamHop &&
        !this.getFault(streamHop.node.id).crashed &&
        (streamHop.node.config.mode === "redis_stream" || streamHop.node.config.mode === "resumable_stream");
      const resumableGw = !gw || gw.config.streamingMode === "resumable_stream";

      if (isStreamBuffer && resumableGw && client.config.reconnectWithLastEventId) {
        let replayed = [];
        if (this.cacheNodes.has(streamHop.node.id)) {
          replayed = this.cacheNodes.get(streamHop.node.id).xread(`run:${runId}`, lastEventId);
        } else {
          replayed = db.all("SELECT seq, line FROM run_logs WHERE run_id = ? AND seq > ? ORDER BY seq", [runId, lastEventId]).rows;
        }
        trace.addHop({
          fromId: svc.id,
          toId: streamHop.node.id,
          edgeId: streamHop.edge.id,
          action: "XREAD_RESUME",
          protocol: "SSE/STREAM",
          status: "cached",
          latencyMs: 4,
          detail: `Resumed from Last-Event-ID=${lastEventId} -> replayed ${replayed.length} chunks (0 gaps!)`,
        });
        return { status: 200, body: { run_id: runId, last_event_id: lastEventId, replayed_count: replayed.length, chunks: replayed } };
      }

      trace.addViolation("SSE_GAP_LOST", "Stream resumed without Redis Stream buffer + Last-Event-ID — chunks emitted while offline were lost!");
      return { status: 200, body: { run_id: runId, replayed_count: 0, chunks: [], lost_chunks: true } };
    }

    // Start new async build run: POST /v1/runs
    const runId = req.body.run_id || `run_${crypto.randomBytes(3).toString("hex")}`;
    const rawChunks = req.body.total_chunks ?? 10;
    const totalChunks = Number(rawChunks);
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_LOG_CHUNKS) {
      return {
        status: 400,
        body: { error: `total_chunks must be an integer between 1 and ${MAX_LOG_CHUNKS}` },
      };
    }
    const cancelAt = simOptions.cancelAtChunk || null;
    const dropFrom = simOptions.dropFromChunk || null;
    const dropTo = simOptions.dropToChunk || null;

    // Idempotent run creation: repeated POST for an existing run_id returns the stored run
    // without appending duplicate chunks into Redis Stream or colliding on run_logs keys.
    const existingRun = db.get("SELECT * FROM runs WHERE run_id = ?", [runId]).row;
    if (existingRun) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "IDEMPOTENT_RUN_HIT",
        protocol: "SQL",
        status: "cached",
        latencyMs: 3,
        detail: `Run ${runId} already exists (status=${existingRun.status})`,
      });
      return {
        status: 200,
        body: {
          run_id: runId,
          status: existingRun.status,
          total_chunks: existingRun.total_chunks,
          deduplicated: true,
        },
      };
    }

    const runIns = db.run("INSERT INTO runs (run_id, status, cancel_requested, total_chunks) VALUES (?, 'RUNNING', 0, ?)", [
      runId,
      totalChunks,
    ]);
    if (!runIns.ok) {
      return { status: 500, body: { error: runIns.error } };
    }
    trace.addHop({
      fromId: svc.id,
      toId: dbHop.node.id,
      edgeId: dbHop.edge.id,
      action: "CREATE_RUN_202",
      protocol: "SQL",
      status: "ok",
      latencyMs: 5,
      detail: `Created async run ${runId} (${totalChunks} log chunks)`,
    });

    const isDecoupled = Boolean(workerHop && !this.getFault(workerHop.node.id).crashed);
    const cacheStream =
      streamHop &&
      !this.getFault(streamHop.node.id).crashed &&
      this.cacheNodes.has(streamHop.node.id) &&
      streamHop.node.config.mode === "redis_stream"
        ? this.cacheNodes.get(streamHop.node.id)
        : null;

    let emitted = 0;
    const receivedLive = [];
    const lost = [];
    let cancelled = false;

    for (let seq = 1; seq <= totalChunks; seq++) {
      if (cancelAt && seq === cancelAt) {
        db.run("UPDATE runs SET cancel_requested = 1 WHERE run_id = ?", [runId]);
        if (workerHop?.node.config.activeCancelCheck) {
          cancelled = true;
          db.run("UPDATE runs SET status = 'CANCELLED' WHERE run_id = ?", [runId]);
          break;
        }
      }
      emitted += 1;
      const line = `[${runId}] step ${seq}/${totalChunks}: building module...`;
      db.run("INSERT INTO run_logs (run_id, seq, line) VALUES (?, ?, ?)", [runId, seq, line]);
      if (cacheStream) {
        cacheStream.xadd(`run:${runId}`, { seq, line });
      }
      const clientDropped = dropFrom && dropTo && seq >= dropFrom && seq <= dropTo;
      if (clientDropped) {
        lost.push(seq);
      } else {
        receivedLive.push(seq);
      }
    }

    if (!cancelled) {
      db.run("UPDATE runs SET status = 'SUCCEEDED' WHERE run_id = ?", [runId]);
    }

    if (workerHop) {
      this.workerNodes.get(workerHop.node.id).processedCount += 1;
      trace.addHop({
        fromId: svc.id,
        toId: workerHop.node.id,
        edgeId: workerHop.edge.id,
        action: cancelled ? "WORKER_CANCELLED" : "WORKER_EMIT_LOGS",
        protocol: "WORKER",
        status: cancelled ? "warn" : "ok",
        latencyMs: 12,
        detail: cancelled
          ? `Aborted at chunk ${emitted}/${totalChunks} on active cancel`
          : `Emitted ${emitted} log chunks${cacheStream ? " into Redis Stream" : ""}`,
      });
    }

    if (cacheStream) {
      trace.addHop({
        fromId: workerHop ? workerHop.node.id : svc.id,
        toId: streamHop.node.id,
        edgeId: streamHop.edge.id,
        action: "XADD_CHUNKS",
        protocol: "REDIS_STREAM",
        status: "ok",
        latencyMs: 4,
        detail: `Buffered ${emitted} chunks in Redis Stream run:${runId}`,
      });
    }

    return {
      status: 202,
      body: {
        run_id: runId,
        decoupled: isDecoupled,
        buffered_stream: Boolean(cacheStream),
        emitted_chunks: emitted,
        received_live: receivedLive,
        dropped_during_offline: lost,
        cancelled,
      },
    };
  }

  /* =========================================================================
   * B07 · 17 Distributed Cache & Affinity Routing
   * ========================================================================= */
  handleDistributedCache(svc, gw, req, trace, simOptions) {
    const dbHop = this.downstream(svc.id, ["database"])[0];
    const cacheHops = this.downstream(svc.id, ["cache"]);
    const db = dbHop ? this.sqliteNodes.get(dbHop.node.id) : null;
    if (!db) return { status: 500, body: { error: "No origin DB wired" } };

    const key = req.body.key || req.path.split("/").pop() || "hot_key";

    // Separate L1 micro-cache from L2 distributed cache shards
    const l1Hop = cacheHops.find((h) => h.node.config.mode === "l1_microcache" && !this.getFault(h.node.id).crashed);
    const l2Hops = cacheHops.filter((h) => h.node.config.mode !== "l1_microcache");
    const healthyL2 = l2Hops.filter((h) => !this.getFault(h.node.id).crashed);

    if (req.method === "PUT" || req.method === "POST") {
      const value = req.body.value ?? "updated_val";
      const cur = db.get("SELECT version FROM kv_origin WHERE k = ?", [key]).row;
      const nextVer = Number(cur?.version || 0) + 1;
      db.run("INSERT OR REPLACE INTO kv_origin (k, v, version, read_count) VALUES (?, ?, ?, COALESCE((SELECT read_count FROM kv_origin WHERE k=?), 0))", [
        key,
        value,
        nextVer,
        key,
      ]);
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: `WRITE_ORIGIN_V${nextVer}`,
        protocol: "SQL",
        status: "ok",
        latencyMs: 8,
        detail: `Origin ${key} = "${value}" (v${nextVer})`,
      });
      // Invalidate or update cache shards safely (monotonic version check)
      for (const ch of healthyL2) {
        this.cacheNodes.get(ch.node.id).set(key, value, { version: nextVer, onlyIfNewer: true });
      }
      if (l1Hop) this.cacheNodes.get(l1Hop.node.id).set(key, value, { version: nextVer, ttlSeconds: 5, onlyIfNewer: true });
      return { status: 200, body: { key, value, version: nextVer } };
    }

    // GET /v1/kv/:key
    if (l1Hop) {
      const l1 = this.cacheNodes.get(l1Hop.node.id);
      const hit = l1.get(key);
      if (hit) {
        trace.addHop({
          fromId: svc.id,
          toId: l1Hop.node.id,
          edgeId: l1Hop.edge.id,
          action: "HIT_L1_MICROCACHE",
          protocol: "MEM",
          status: "cached",
          latencyMs: 1,
          detail: `L1 micro-cache shielded hot key "${key}" (v${hit.version})`,
        });
        return { status: 200, body: { key, value: hit.value, version: hit.version, cache_status: "HIT_L1", shard_id: l1Hop.node.id } };
      }
    }

    // Choose L2 shard using consistent hashing (with live bounded-load tracking) or modulo
    let chosenL2 = null;
    if (healthyL2.length > 0) {
      const strategy = gw?.config.routingStrategy || svc.config.routingStrategy || "round_robin";
      if (strategy === "consistent_hash" || strategy === "consistent_hash_bounded") {
        if (!this.serviceLoads.has(svc.id)) this.serviceLoads.set(svc.id, new Map());
        const loads = this.serviceLoads.get(svc.id);
        const picked = selectConsistentHashNode(
          healthyL2.map((h) => h.node),
          key,
          { boundedLoad: strategy === "consistent_hash_bounded", loads }
        );
        loads.set(picked.id, (loads.get(picked.id) || 0) + 1);
        chosenL2 = healthyL2.find((h) => h.node.id === picked.id);
      } else {
        // Modulo hashing over healthy count -> remaps almost everything when a node dies!
        const hash = crypto.createHash("sha256").update(key).digest()[0];
        chosenL2 = healthyL2[hash % healthyL2.length];
      }

      const l2 = this.cacheNodes.get(chosenL2.node.id);
      const hit = l2.get(key);
      if (hit) {
        if (l1Hop) this.cacheNodes.get(l1Hop.node.id).set(key, hit.value, { version: hit.version, ttlSeconds: 5 });
        trace.addHop({
          fromId: svc.id,
          toId: chosenL2.node.id,
          edgeId: chosenL2.edge.id,
          action: "HIT_L2",
          protocol: "REDIS",
          status: "cached",
          latencyMs: this.nodeLatency(chosenL2.node.id, 2),
          detail: `Cache HIT on ${chosenL2.node.label} (v${hit.version})`,
        });
        return { status: 200, body: { key, value: hit.value, version: hit.version, cache_status: "HIT_L2", shard_id: chosenL2.node.id } };
      }
      trace.addHop({
        fromId: svc.id,
        toId: chosenL2.node.id,
        edgeId: chosenL2.edge.id,
        action: "MISS_L2",
        protocol: "REDIS",
        status: "warn",
        latencyMs: 2,
        detail: `Cache MISS on ${chosenL2.node.label} -> fallback to Origin`,
      });
    }

    // Origin read (singleflight coalescing if concurrent stampede!)
    const stampedeSize = Number(simOptions.concurrentStampede || 1);
    const originReads = svc.config.singleflightEnabled ? 1 : stampedeSize;
    db.run("UPDATE kv_origin SET read_count = read_count + ? WHERE k = ?", [originReads, key]);
    let row = db.get("SELECT * FROM kv_origin WHERE k = ?", [key]).row;
    if (!row) {
      db.run("INSERT INTO kv_origin (k, v, version, read_count) VALUES (?, ?, 1, ?)", [key, `val_${key}`, originReads]);
      row = db.get("SELECT * FROM kv_origin WHERE k = ?", [key]).row;
    }

    trace.addHop({
      fromId: svc.id,
      toId: dbHop.node.id,
      edgeId: dbHop.edge.id,
      action: originReads > 1 ? `STAMPEDE_X${originReads}` : "ORIGIN_READ",
      protocol: "SQL",
      status: originReads > 1 ? "error" : "ok",
      latencyMs: this.nodeLatency(dbHop.node.id, originReads > 1 ? 45 : 12),
      sql: `SELECT * FROM kv_origin WHERE k = '${key}'`,
      detail:
        originReads > 1
          ? `STAMPEDE! ${originReads} concurrent misses hit SQLite (enable singleflightEnabled!)`
          : stampedeSize > 1
          ? `Singleflight coalesced ${stampedeSize} misses into 1 origin read!`
          : `Loaded ${key}@v${row.version} from SQLite`,
    });

    if (originReads > 1) {
      trace.addViolation("CACHE_STAMPEDE", `${originReads} duplicate origin reads hit SQLite simultaneously.`);
    }

    // Populate cache (respecting stale-overwrite protection if simulated)
    const writeBackVer = simOptions.staleWriteBackVersion ?? row.version;
    if (chosenL2) {
      this.cacheNodes.get(chosenL2.node.id).set(key, row.v, { version: writeBackVer, onlyIfNewer: true });
    }
    if (l1Hop) {
      this.cacheNodes.get(l1Hop.node.id).set(key, row.v, { version: writeBackVer, ttlSeconds: 5, onlyIfNewer: true });
    }

    return {
      status: 200,
      body: {
        key,
        value: row.v,
        version: row.version,
        cache_status: "MISS",
        shard_id: chosenL2?.node.id || null,
        origin_reads: originReads,
      },
    };
  }

  /* =========================================================================
   * B08 · 18 Contention & Reservations
   * ========================================================================= */
  handleContentionReservations(svc, req, trace) {
    const dbHop = this.downstream(svc.id, ["database"])[0];
    const db = dbHop ? this.sqliteNodes.get(dbHop.node.id) : null;
    if (!db) return { status: 500, body: { error: "No inventory DB wired" } };
    if (this.getFault(dbHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "DB_UNREACHABLE",
        protocol: "SQL",
        status: "error",
        latencyMs: 10,
        detail: `${dbHop.node.label} is crashed`,
      });
      return { status: 503, body: { error: `${dbHop.node.label} is crashed` } };
    }

    // Confirm hold: POST /v1/holds/:id/confirm
    if (req.path.includes("/confirm")) {
      const holdId = req.body.hold_id || req.path.split("/")[3];
      const fenceToken = req.headers["X-Fencing-Token"] ?? req.body.fencing_token;
      const hold = db.get("SELECT * FROM holds WHERE hold_id = ?", [holdId]).row;
      if (!hold) return { status: 404, body: { error: "Hold not found" } };

      const curInv = db.get("SELECT * FROM inventory WHERE item_id = ?", [hold.item_id]).row;
      const enforce = Boolean(svc.config.fencingTokensEnabled && dbHop.node.config.fencingEnforced);
      const effectiveToken = fenceToken != null && fenceToken !== "" ? Number(fenceToken) : Number(hold.fencing_token || 0);

      // Always validate stored hold token and current inventory ownership when fencing is enabled,
      // even if the caller omits the X-Fencing-Token header!
      if (enforce) {
        const fence = db.checkFencing(hold.item_id, effectiveToken, true);
        const superseded = Boolean(curInv && curInv.hold_id && curInv.hold_id !== holdId);
        const tokenMismatch = Boolean(curInv && Number(curInv.fencing_token || 0) > effectiveToken);
        if (!fence.ok || superseded || tokenMismatch) {
          trace.addHop({
            fromId: svc.id,
            toId: dbHop.node.id,
            edgeId: dbHop.edge.id,
            action: "FENCE_REJECT_409",
            protocol: "SQL",
            status: "cached",
            latencyMs: 3,
            detail: superseded
              ? `Rejected superseded hold ${holdId} (current holder=${curInv.hold_id}, token=${curInv.fencing_token})`
              : `Rejected stale fencing_token=${effectiveToken} < current=${Math.max(fence.prev, Number(curInv?.fencing_token || 0))}`,
          });
          return {
            status: 409,
            body: {
              error: superseded ? "Hold superseded by newer fencing token" : "Stale fencing token",
              rejected_token: effectiveToken,
              current_token: Math.max(fence.prev, Number(curInv?.fencing_token || 0)),
            },
          };
        }
      } else if (fenceToken != null) {
        db.checkFencing(hold.item_id, effectiveToken, false);
      }

      if (hold.status === "CONFIRMED") {
        if (svc.config.idempotencyEnabled) {
          trace.addHop({
            fromId: svc.id,
            toId: dbHop.node.id,
            edgeId: dbHop.edge.id,
            action: "IDEMPOTENT_CONFIRM",
            protocol: "SQL",
            status: "cached",
            latencyMs: 3,
            detail: `Hold ${holdId} already CONFIRMED -> idempotent 200 (0 double-charge)`,
          });
          return { status: 200, body: { hold_id: holdId, status: "CONFIRMED", deduplicated: true, charges: 1 } };
        }
        // Without idempotency, records duplicate charge!
        db.run("UPDATE holds SET confirm_count = confirm_count + 1 WHERE hold_id = ?", [holdId]);
        trace.addViolation("DOUBLE_CONFIRM_CHARGE", `Hold ${holdId} confirmed multiple times without idempotency!`);
        return { status: 200, body: { hold_id: holdId, status: "CONFIRMED", deduplicated: false, charges: 2 } };
      }

      if (enforce) {
        const invUpd = db.run(
          "UPDATE inventory SET status = 'CONFIRMED', owner_id = ? WHERE item_id = ? AND hold_id = ? AND fencing_token = ?",
          [hold.owner_id, hold.item_id, holdId, effectiveToken]
        );
        if (!invUpd.ok || !invUpd.changes) {
          return { status: 409, body: { error: "Inventory hold/token mismatch on confirm", hold_id: holdId } };
        }
      } else {
        db.run("UPDATE inventory SET status = 'CONFIRMED', owner_id = ? WHERE item_id = ?", [hold.owner_id, hold.item_id]);
      }
      db.run("UPDATE holds SET status = 'CONFIRMED', confirm_count = confirm_count + 1 WHERE hold_id = ?", [holdId]);
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "CONFIRM_HOLD",
        protocol: "SQL",
        status: "ok",
        latencyMs: 6,
        sql: `UPDATE inventory SET status='CONFIRMED' WHERE item_id='${hold.item_id}'`,
        detail: `Confirmed ${hold.item_id} for ${hold.owner_id} (token=${hold.fencing_token})`,
      });
      return { status: 200, body: { hold_id: holdId, item_id: hold.item_id, status: "CONFIRMED", fencing_token: hold.fencing_token } };
    }

    // Create TTL Hold: POST /v1/holds
    const itemId = req.body.item_id || "seat_A12";
    const ownerId = req.body.owner_id || `user_${crypto.randomBytes(2).toString("hex")}`;
    const idemKey = req.headers["Idempotency-Key"] || req.body.idempotency_key || `${ownerId}:${itemId}`;
    const forceExpirePrev = Boolean(req.body.expire_previous);

    if (svc.config.idempotencyEnabled) {
      const prev = db.get("SELECT * FROM holds WHERE idempotency_key = ?", [idemKey]).row;
      if (prev) {
        return { status: 200, body: { ...prev, deduplicated: true } };
      }
    }

    const inv = db.get("SELECT * FROM inventory WHERE item_id = ?", [itemId]).row;
    if (!inv) {
      db.run("INSERT INTO inventory (item_id, status, fencing_token) VALUES (?, 'AVAILABLE', 0)", [itemId]);
    }
    const curInv = db.get("SELECT * FROM inventory WHERE item_id = ?", [itemId]).row;

    if (curInv.status !== "AVAILABLE" && !forceExpirePrev) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "ITEM_TAKEN_409",
        protocol: "SQL",
        status: "warn",
        latencyMs: 4,
        detail: `${itemId} already ${curInv.status} by ${curInv.owner_id}`,
      });
      return { status: 409, body: { error: "Item already held/confirmed", item_id: itemId, holder: curInv.owner_id } };
    }

    const token = svc.config.fencingTokensEnabled ? ++this.fencingCounter : 1;
    const holdId = `hold_${crypto.randomBytes(3).toString("hex")}`;
    db.checkFencing(itemId, token, Boolean(dbHop.node.config.fencingEnforced));
    db.run("UPDATE inventory SET status = 'HELD', owner_id = ?, hold_id = ?, fencing_token = ? WHERE item_id = ?", [
      ownerId,
      holdId,
      token,
      itemId,
    ]);
    db.run(
      "INSERT INTO holds (hold_id, item_id, owner_id, fencing_token, status, idempotency_key, confirm_count) VALUES (?, ?, ?, ?, 'HELD', ?, 0)",
      [holdId, itemId, ownerId, token, idemKey]
    );

    trace.addHop({
      fromId: svc.id,
      toId: dbHop.node.id,
      edgeId: dbHop.edge.id,
      action: `ATOMIC_HOLD_T${token}`,
      protocol: "SQL",
      status: "ok",
      latencyMs: this.nodeLatency(dbHop.node.id, 6),
      sql: `UPDATE inventory SET status='HELD', fencing_token=${token} WHERE item_id='${itemId}'`,
      detail: `${ownerId} acquired ${itemId} (fencing_token=${token})`,
    });
    return { status: 201, body: { hold_id: holdId, item_id: itemId, owner_id: ownerId, status: "HELD", fencing_token: token } };
  }

  /* =========================================================================
   * B09 · 19 Metering & Metrics Pipeline
   * ========================================================================= */
  handleMeteringPipeline(svc, req, trace) {
    const queueHop = this.downstream(svc.id, ["queue"])[0];
    const dbHops = this.downstream(svc.id, ["database"]);
    const primaryDbHop = dbHops[0];
    const db = primaryDbHop ? this.sqliteNodes.get(primaryDbHop.node.id) : null;
    if (!db) return { status: 500, body: { error: "No metering DB wired" } };
    if (this.getFault(primaryDbHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: primaryDbHop.node.id,
        edgeId: primaryDbHop.edge.id,
        action: "DB_UNREACHABLE",
        protocol: "SQL",
        status: "error",
        latencyMs: 10,
        detail: `${primaryDbHop.node.label} is crashed`,
      });
      return { status: 503, body: { error: `${primaryDbHop.node.label} is crashed` } };
    }

    // Seal invoice: POST /v1/invoices/seal
    if (req.path.includes("/seal")) {
      const orgId = req.body.org_id || "org_acme";
      const existingSealed = db.get("SELECT * FROM invoice_ledger WHERE org_id = ? AND sealed = 1", [orgId]).row;
      if (existingSealed) {
        trace.addHop({
          fromId: svc.id,
          toId: primaryDbHop.node.id,
          edgeId: primaryDbHop.edge.id,
          action: "INVOICE_ALREADY_SEALED",
          protocol: "SQL",
          status: "cached",
          latencyMs: 3,
          detail: `Returned existing sealed invoice for ${orgId} (${existingSealed.total_cost_cents}¢, adj=${existingSealed.adjustment_cents}¢)`,
        });
        return {
          status: 200,
          body: {
            invoice_id: existingSealed.invoice_id,
            org_id: orgId,
            total_cost_cents: existingSealed.total_cost_cents,
            adjustment_cents: existingSealed.adjustment_cents,
            sealed: true,
            already_sealed: true,
          },
        };
      }
      const sumRow = db.get("SELECT COALESCE(SUM(cost_cents), 0) AS total FROM raw_events WHERE org_id = ?", [orgId]).row;
      const total = Number(sumRow?.total || 0);
      db.run("INSERT OR IGNORE INTO invoice_ledger (invoice_id, org_id, total_cost_cents, sealed, adjustment_cents) VALUES (?, ?, ?, 1, 0)", [
        `inv_${orgId}_2026_11`,
        orgId,
        total,
      ]);
      trace.addHop({
        fromId: svc.id,
        toId: primaryDbHop.node.id,
        edgeId: primaryDbHop.edge.id,
        action: "SEAL_INVOICE",
        protocol: "SQL",
        status: "ok",
        latencyMs: 5,
        detail: `Sealed immutable invoice for ${orgId}: ${total} cents`,
      });
      return { status: 200, body: { org_id: orgId, total_cost_cents: total, adjustment_cents: 0, sealed: true } };
    }

    // Ingest usage event: POST /v1/usage
    const eventId = req.body.event_id || `usage:${crypto.randomBytes(3).toString("hex")}:v1`;
    const orgId = req.body.org_id || "org_acme";
    const tokens = Number(req.body.tokens || 1000);
    const costCents = Number(req.body.cost_cents || 5);
    const lateEvent = Boolean(req.body.late_after_cutoff);

    if (queueHop && !this.getFault(queueHop.node.id).crashed) {
      const q = this.queueNodes.get(queueHop.node.id);
      q.enqueue({ id: eventId, tenantId: orgId, payload: { eventId, orgId, tokens, costCents, lateEvent }, dedupKey: eventId });
      trace.addHop({
        fromId: svc.id,
        toId: queueHop.node.id,
        edgeId: queueHop.edge.id,
        action: "INGEST_LOG",
        protocol: "KAFKA",
        status: "ok",
        latencyMs: 2,
        detail: `Appended ${eventId} (${orgId}, ${costCents}¢) to ${queueHop.node.label}`,
      });
    }

    // Check deterministic event_id dedup!
    const dedupOn = Boolean(svc.config.idempotencyEnabled && primaryDbHop.node.config.uniqueDedupIndex);
    if (dedupOn) {
      const exists = db.get("SELECT event_id FROM raw_events WHERE event_id = ?", [eventId]).row;
      if (exists) {
        trace.addHop({
          fromId: svc.id,
          toId: primaryDbHop.node.id,
          edgeId: primaryDbHop.edge.id,
          action: "DEDUP_EVENT_ID",
          protocol: "SQL",
          status: "cached",
          latencyMs: 3,
          sql: `INSERT OR IGNORE INTO raw_events (event_id...) -- '${eventId}' duplicate`,
          detail: `Skipped duplicate event ${eventId} (0 double-billing!)`,
        });
        return { status: 200, body: { event_id: eventId, deduplicated: true } };
      }
    }

    const rowKey = dedupOn ? eventId : `${eventId}#dup_${crypto.randomBytes(2).toString("hex")}`;
    db.run("INSERT INTO raw_events (event_id, org_id, tokens, cost_cents) VALUES (?, ?, ?, ?)", [
      rowKey,
      orgId,
      tokens,
      costCents,
    ]);

    // Update rollup
    db.run(
      "INSERT INTO dashboard_rollups (org_id, bucket, total_tokens, total_cost_cents) VALUES (?, '2026-11', ?, ?) ON CONFLICT(org_id, bucket) DO UPDATE SET total_tokens = total_tokens + excluded.total_tokens, total_cost_cents = total_cost_cents + excluded.total_cost_cents",
      [orgId, tokens, costCents]
    );

    // Handle late event after invoice sealed
    const inv = db.get("SELECT * FROM invoice_ledger WHERE org_id = ? AND sealed = 1", [orgId]).row;
    let adjustmentRecorded = false;
    if (inv && lateEvent) {
      if (svc.config.immutableInvoiceLedger) {
        db.run("UPDATE invoice_ledger SET adjustment_cents = adjustment_cents + ? WHERE invoice_id = ?", [
          costCents,
          inv.invoice_id,
        ]);
        adjustmentRecorded = true;
      } else {
        db.run("UPDATE invoice_ledger SET total_cost_cents = total_cost_cents + ? WHERE invoice_id = ?", [
          costCents,
          inv.invoice_id,
        ]);
        trace.addViolation("SEALED_INVOICE_MUTATED", "Late event mutated a sealed monthly invoice instead of writing an adjustment entry!");
      }
    }

    trace.addHop({
      fromId: queueHop ? queueHop.node.id : svc.id,
      toId: primaryDbHop.node.id,
      edgeId: primaryDbHop.edge.id,
      action: adjustmentRecorded ? "LEDGER_ADJUSTMENT" : "ROLLUP_COMMIT",
      protocol: "SQL",
      status: "ok",
      latencyMs: 5,
      detail: adjustmentRecorded
        ? `Sealed invoice untouched; recorded +${costCents}¢ next-cycle adjustment`
        : `Metered ${orgId}: +${tokens} tok (+${costCents}¢)`,
    });

    return { status: 202, body: { event_id: eventId, org_id: orgId, deduplicated: false, adjustment_recorded: adjustmentRecorded } };
  }

  /* =========================================================================
   * B10 · 20 Multi-Tenant AuthZ
   * ========================================================================= */
  handleMultiTenantAuthz(svc, client, req, trace) {
    const authzHop = this.downstream(svc.id, ["authz", "database"])[0];
    const cacheHop = this.downstream(svc.id, ["cache"])[0];
    if (!authzHop) return { status: 500, body: { error: "No AuthZ tuple store wired" } };

    // Fail-closed check when policy store is crashed!
    if (this.getFault(authzHop.node.id).crashed) {
      const failClosed = svc.config.authzFailClosed !== false;
      trace.addHop({
        fromId: svc.id,
        toId: authzHop.node.id,
        edgeId: authzHop.edge.id,
        action: failClosed ? "AUTHZ_FAIL_CLOSED" : "AUTHZ_FAIL_OPEN_LEAK",
        protocol: "AUTHZ",
        status: failClosed ? "warn" : "error",
        latencyMs: 5,
        detail: failClosed ? "Policy store crashed -> FAIL-CLOSED (403 Denied)" : "SECURITY LEAK: allowed when policy store crashed!",
      });
      if (!failClosed) {
        trace.addViolation("AUTHZ_FAIL_OPEN_LEAK", "AuthZ failed open during policy store outage!");
        return { status: 200, body: { allowed: true, leaked: true } };
      }
      return { status: 403, body: { allowed: false, error: "Policy store unreachable (fail-closed)" } };
    }

    const db = this.sqliteNodes.get(authzHop.node.id);

    // Revoke tuple: POST /v1/authz/revoke
    if (req.path.includes("/revoke")) {
      const { object, relation, subject } = req.body;
      db.run("DELETE FROM authz_tuples WHERE object = ? AND relation = ? AND subject = ?", [object, relation, subject]);
      this.authzRevision += 1;
      trace.addHop({
        fromId: svc.id,
        toId: authzHop.node.id,
        edgeId: authzHop.edge.id,
        action: `REVOKE_REV_${this.authzRevision}`,
        protocol: "SQL",
        status: "warn",
        latencyMs: 5,
        sql: `DELETE FROM authz_tuples WHERE subject='${subject}' AND object='${object}'`,
        detail: `Revoked ${subject} from ${object} (watermark rev=${this.authzRevision})`,
      });
      return { status: 200, body: { revoked: true, revision: this.authzRevision } };
    }

    const subject = req.body.subject || "user:alice";
    const object = req.body.object || "doc:secret";
    const minRevision = Number(req.body.min_revision ?? (client.config.passMinRevisionZookie ? this.authzRevision : 0));

    // Zero-reindex search ACL filtering: POST /v1/authz/search
    if (req.path.includes("/search")) {
      const docs = db.all("SELECT doc_id, container_id, title FROM documents").rows;
      const preFilter = svc.config.authzEnforcement === "zookie_watermark" || Boolean(authzHop.node.config.zeroReindexAcl);
      const visible = preFilter
        ? docs.filter((d) => this.evaluateTupleAccess(db, subject, d.container_id) || this.evaluateTupleAccess(db, subject, d.doc_id))
        : docs; // stale search index without ACL pre-filtering leaks revoked docs!
      trace.addHop({
        fromId: svc.id,
        toId: authzHop.node.id,
        edgeId: authzHop.edge.id,
        action: preFilter ? "ACL_PREFILTER_SEARCH" : "STALE_SEARCH_LEAK",
        protocol: "AUTHZ",
        status: preFilter ? "ok" : "error",
        latencyMs: 7,
        detail: preFilter
          ? `Filtered to ${visible.length}/${docs.length} authorized docs at query time`
          : `Leaked ${docs.length} docs without query-time ACL filter!`,
      });
      return { status: 200, body: { subject, docs: visible, pre_filtered: preFilter } };
    }

    // Permission check: POST /v1/authz/check
    const cacheKey = `${authzHop.node.id}:${subject}->${object}`;
    const watermarkOn = svc.config.authzEnforcement === "zookie_watermark" && Boolean(authzHop.node.config.watermarkEnabled);
    if (cacheHop && !this.getFault(cacheHop.node.id).crashed) {
      const cached = this.authzCache.get(cacheKey);
      if (cached) {
        if (!watermarkOn || cached.revision >= minRevision) {
          trace.addHop({
            fromId: svc.id,
            toId: cacheHop.node.id,
            edgeId: cacheHop.edge.id,
            action: cached.revision < this.authzRevision ? "STALE_CACHE_ALLOW" : "AUTHZ_CACHE_HIT",
            protocol: "REDIS",
            status: cached.revision < this.authzRevision ? "error" : "cached",
            latencyMs: 2,
            detail:
              cached.revision < this.authzRevision
                ? `STALE ALLOW! Cached rev=${cached.revision} < current rev=${this.authzRevision}`
                : `Cache HIT at fresh rev=${cached.revision}`,
          });
          if (cached.revision < this.authzRevision && cached.allowed) {
            trace.addViolation("STALE_AUTHZ_ALLOW", `Returned stale cached allow after revocation (rev ${cached.revision} < ${this.authzRevision}).`);
          }
          return { status: 200, body: { allowed: cached.allowed, evaluated_at_revision: cached.revision, cached: true } };
        }
      }
    }

    const allowed = this.evaluateTupleAccess(db, subject, object);
    this.authzCache.set(cacheKey, { allowed, revision: this.authzRevision });
    trace.addHop({
      fromId: svc.id,
      toId: authzHop.node.id,
      edgeId: authzHop.edge.id,
      action: allowed ? "ALLOW" : "DENY",
      protocol: "SQL",
      status: allowed ? "ok" : "warn",
      latencyMs: 6,
      sql: `WITH RECURSIVE graph AS (...) -- check ${subject} -> ${object}`,
      detail: `${subject} -> ${object}: ${allowed ? "ALLOWED" : "DENIED"} (rev=${this.authzRevision})`,
    });
    return { status: 200, body: { allowed, evaluated_at_revision: this.authzRevision, cached: false } };
  }

  evaluateTupleAccess(db, subject, object) {
    // BFS over Zanzibar-lite tuples: subject -> groups -> containers -> object
    const rows = db.all("SELECT object, relation, subject FROM authz_tuples").rows;
    const owned = new Set([subject]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const r of rows) {
        if (owned.has(r.subject) && !owned.has(r.object)) {
          owned.add(r.object);
          changed = true;
        }
      }
    }
    return owned.has(object);
  }

  /* =========================================================================
   * B11 · 21 Durable Workflows
   * ========================================================================= */
  handleDurableWorkflows(svc, req, trace, simOptions) {
    const dbHop = this.downstream(svc.id, ["database"])[0];
    const workerHops = this.downstream(svc.id, ["worker"]);
    const execWorkerHop = workerHops.find((h) => h.node.config.role !== "side_effect_external") || workerHops[0];
    const externalHop =
      workerHops.find((h) => h.node.config.role === "side_effect_external") ||
      (execWorkerHop ? this.downstream(execWorkerHop.node.id, ["worker"])[0] : null);
    const db = dbHop ? this.sqliteNodes.get(dbHop.node.id) : null;
    if (!db) return { status: 500, body: { error: "No workflow history DB wired" } };
    if (this.getFault(dbHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: dbHop.node.id,
        edgeId: dbHop.edge.id,
        action: "DB_UNREACHABLE",
        protocol: "SQL",
        status: "error",
        latencyMs: 10,
        detail: `${dbHop.node.label} is crashed`,
      });
      return { status: 503, body: { error: `${dbHop.node.label} is crashed`, status: "FAILED" } };
    }
    if (execWorkerHop && this.getFault(execWorkerHop.node.id).crashed) {
      trace.addHop({
        fromId: svc.id,
        toId: execWorkerHop.node.id,
        edgeId: execWorkerHop.edge.id,
        action: "WORKER_DOWN",
        protocol: "WORKER",
        status: "error",
        latencyMs: 10,
        detail: `${execWorkerHop.node.label} is crashed`,
      });
      return { status: 503, body: { error: `${execWorkerHop.node.label} is crashed`, status: "FAILED" } };
    }

    const wfId = req.body.workflow_id || `wf_${crypto.randomBytes(3).toString("hex")}`;
    const steps = [
      { seq: 1, name: "reserve_inventory", compensation: "release_inventory" },
      { seq: 2, name: "charge_card", compensation: "refund_card", external: true },
      { seq: 3, name: "ship_order", compensation: "cancel_shipment" },
    ];

    db.run("INSERT OR IGNORE INTO workflows (wf_id, status, current_step, input_json) VALUES (?, 'RUNNING', 0, ?)", [
      wfId,
      JSON.stringify(req.body.input || { amount_cents: 4900 }),
    ]);

    const checkpointOn = Boolean(execWorkerHop?.node.config.stepCheckpointEnabled);
    const extWorker = externalHop ? this.workerNodes.get(externalHop.node.id) : null;
    const crashAfterStep = simOptions.crashAfterSideEffectStep || null;
    const failStep = simOptions.failStep || null;

    let executedSteps = [];
    let skippedReplayed = [];
    let compensated = [];

    const runAttempt = (attemptNum) => {
      for (const st of steps) {
        const idemKey = `${wfId}:step:${st.seq}`;
        // Replay check from durable SQLite workflow_history!
        if (checkpointOn) {
          const done = db.get("SELECT * FROM workflow_history WHERE wf_id = ? AND seq = ? AND status = 'COMPLETED'", [
            wfId,
            st.seq,
          ]).row;
          if (done) {
            skippedReplayed.push(st.name);
            continue;
          }
        }

        // Fail step (triggers Saga compensation!)
        if (failStep === st.name) {
          db.run(
            "INSERT OR REPLACE INTO workflow_history (wf_id, seq, step_name, idempotency_key, status, compensation) VALUES (?, ?, ?, ?, 'FAILED', ?)",
            [wfId, st.seq, st.name, idemKey, st.compensation]
          );
          trace.addHop({
            fromId: svc.id,
            toId: execWorkerHop ? execWorkerHop.node.id : dbHop.node.id,
            action: `STEP_FAIL_${st.name.toUpperCase()}`,
            protocol: "WORKFLOW",
            status: "error",
            latencyMs: 8,
            detail: `Step ${st.name} failed permanently`,
          });

          if (svc.config.sagaCompensationEnabled) {
            const completed = db.all(
              "SELECT * FROM workflow_history WHERE wf_id = ? AND status = 'COMPLETED' ORDER BY seq DESC",
              [wfId]
            ).rows;
            let compFailed = false;
            for (const c of completed) {
              if (c.compensation === "refund_card" && externalHop) {
                if (this.getFault(externalHop.node.id).crashed || !extWorker) {
                  compFailed = true;
                  trace.addHop({
                    fromId: execWorkerHop ? execWorkerHop.node.id : svc.id,
                    toId: externalHop.node.id,
                    edgeId: externalHop.edge.id,
                    action: "EXT_REFUND_UNAVAILABLE",
                    protocol: "HTTPS",
                    status: "error",
                    latencyMs: 10,
                    detail: `${externalHop.node.label} is crashed — cannot issue external refund_card!`,
                  });
                  break;
                }
                const compKey = `${wfId}:comp:${c.seq}`;
                const refundRes = extWorker.executeSideEffect({
                  action: "refund_card",
                  idempotencyKey: compKey,
                  payload: { wfId, step: c.step_name },
                });
                trace.addHop({
                  fromId: execWorkerHop ? execWorkerHop.node.id : svc.id,
                  toId: externalHop.node.id,
                  edgeId: externalHop.edge.id,
                  action: refundRes.deduplicated ? "EXT_REFUND_REPLAY" : "EXT_REFUND_CARD",
                  protocol: "HTTPS",
                  status: "warn",
                  latencyMs: 11,
                  detail: `Executed external refund_card (key=${compKey})`,
                });
              }
              compensated.push(c.compensation);
              db.run("UPDATE workflow_history SET status = 'COMPENSATED' WHERE wf_id = ? AND seq = ?", [wfId, c.seq]);
            }
            if (compFailed) {
              db.run("UPDATE workflows SET status = 'COMPENSATION_FAILED' WHERE wf_id = ?", [wfId]);
              return "UNAVAILABLE";
            }
            db.run("UPDATE workflows SET status = 'COMPENSATED' WHERE wf_id = ?", [wfId]);
            trace.addHop({
              fromId: execWorkerHop ? execWorkerHop.node.id : svc.id,
              toId: dbHop.node.id,
              edgeId: dbHop.edge.id,
              action: "SAGA_COMPENSATE",
              protocol: "SQL",
              status: "warn",
              latencyMs: 9,
              detail: `Compensated in reverse order: ${compensated.join(" -> ")}`,
            });
          } else {
            db.run("UPDATE workflows SET status = 'FAILED_PARTIAL' WHERE wf_id = ?", [wfId]);
            trace.addViolation("NO_SAGA_COMPENSATION", "Workflow failed mid-flight leaving inventory reserved and card charged!");
          }
          return "FAILED";
        }

        // Execute external side effect if step calls external API (gated on external worker health!)
        if (st.external && externalHop) {
          if (this.getFault(externalHop.node.id).crashed || !extWorker) {
            db.run("UPDATE workflows SET status = 'FAILED' WHERE wf_id = ?", [wfId]);
            trace.addHop({
              fromId: execWorkerHop ? execWorkerHop.node.id : svc.id,
              toId: externalHop.node.id,
              edgeId: externalHop.edge.id,
              action: "EXT_UNAVAILABLE",
              protocol: "HTTPS",
              status: "error",
              latencyMs: 10,
              detail: `${externalHop.node.label} is crashed (503)`,
            });
            return "UNAVAILABLE";
          }
          const extKey = execWorkerHop?.node.config.externalIdempotencyEnabled ? idemKey : null;
          const extRes = extWorker.executeSideEffect({ action: st.name, idempotencyKey: extKey, payload: { wfId } });
          trace.addHop({
            fromId: execWorkerHop ? execWorkerHop.node.id : svc.id,
            toId: externalHop.node.id,
            edgeId: externalHop.edge.id,
            action: extRes.deduplicated ? "EXT_IDEMPOTENT_REPLAY" : "EXT_CHARGE_CARD",
            protocol: "HTTPS",
            status: extRes.deduplicated ? "cached" : "ok",
            latencyMs: 11,
            detail: extRes.deduplicated
              ? `External API deduplicated key=${extKey} (0 double-charge!)`
              : `Called external ${st.name} (key=${extKey || "NONE"})`,
          });
        }

        // Crash-after-side-effect window! Crashes BEFORE writing checkpoint to SQLite!
        if (attemptNum === 1 && crashAfterStep === st.name) {
          trace.addHop({
            fromId: svc.id,
            toId: execWorkerHop ? execWorkerHop.node.id : svc.id,
            action: "CRASH_BEFORE_CHECKPOINT",
            protocol: "WORKER",
            status: "error",
            latencyMs: 6,
            detail: `Worker CRASHED right after ${st.name} side-effect before saving checkpoint!`,
          });
          return "CRASHED";
        }

        executedSteps.push(st.name);
        db.run(
          "INSERT OR REPLACE INTO workflow_history (wf_id, seq, step_name, idempotency_key, status, compensation) VALUES (?, ?, ?, ?, 'COMPLETED', ?)",
          [wfId, st.seq, st.name, idemKey, st.compensation]
        );
        db.run("UPDATE workflows SET current_step = ? WHERE wf_id = ?", [st.seq, wfId]);
      }
      db.run("UPDATE workflows SET status = 'COMPLETED' WHERE wf_id = ?", [wfId]);
      return "COMPLETED";
    };

    let outcome = runAttempt(1);
    if (outcome === "CRASHED") {
      // Recovery worker resumes!
      outcome = runAttempt(2);
    }

    const totalCharges = extWorker
      ? extWorker.externalCalls.filter((c) => c.payload?.wfId === wfId && c.action === "charge_card").length
      : 0;
    const totalRefunds = extWorker
      ? extWorker.externalCalls.filter((c) => c.payload?.wfId === wfId && c.action === "refund_card").length
      : 0;
    if (totalCharges > 1) {
      trace.addViolation("DOUBLE_SIDE_EFFECT", `External charge_card fired ${totalCharges} times for ${wfId}!`);
    }

    return {
      status: outcome === "UNAVAILABLE" ? 503 : outcome === "COMPLETED" ? 200 : 202,
      body: {
        workflow_id: wfId,
        status: db.get("SELECT status FROM workflows WHERE wf_id = ?", [wfId]).row?.status || outcome,
        executed_steps: executedSteps,
        skipped_replayed: skippedReplayed,
        compensated,
        external_charges: totalCharges,
        external_refunds: totalRefunds,
      },
    };
  }

  /* =========================================================================
   * B12 · 22 Replicated KV Store
   * ========================================================================= */
  handleReplicatedKv(svc, client, req, trace, simOptions) {
    const dbHops = this.downstream(svc.id, ["database"]);
    if (!dbHops.length) return { status: 500, body: { error: "No KV database nodes wired" } };

    // Discover primary and replicas (including replicas chained off primary OR directly wired to svc)
    let primaryHop = dbHops.find((h) => h.node.config.role === "primary") || dbHops[0];
    let replicaHops = [
      ...dbHops.filter((h) => h.node.id !== primaryHop.node.id),
      ...this.downstream(primaryHop.node.id, ["database"]),
    ];
    // Deduplicate replicas
    const seenRep = new Set([primaryHop.node.id]);
    replicaHops = replicaHops.filter((h) => {
      if (seenRep.has(h.node.id)) return false;
      seenRep.add(h.node.id);
      return true;
    });

    const key = req.body.key || req.path.split("/").pop() || "config_key";

    // Failover: if primary is crashed, promote highest-term healthy replica!
    let activeLeaderHop = primaryHop;
    if (this.getFault(primaryHop.node.id).crashed) {
      const healthyRep = replicaHops.find((h) => !this.getFault(h.node.id).crashed);
      if (!healthyRep) return { status: 503, body: { error: "No healthy DB nodes available" } };
      activeLeaderHop = healthyRep;
      const repDb = this.sqliteNodes.get(healthyRep.node.id);
      repDb.term = Math.max(repDb.term, (this.sqliteNodes.get(primaryHop.node.id)?.term || 1) + 1);
      trace.addHop({
        fromId: svc.id,
        toId: healthyRep.node.id,
        edgeId: healthyRep.edge.id,
        action: `LEADER_FAILOVER_TERM_${repDb.term}`,
        protocol: "RAFT",
        status: "warn",
        latencyMs: 12,
        detail: `${primaryHop.node.label} crashed -> promoted ${healthyRep.node.label} (term=${repDb.term})`,
      });
    }

    // Explicit zombie leader write test (split-brain old leader with stale term!)
    if (simOptions.zombieLeaderWrite) {
      const oldTerm = Number(req.body.term || 1);
      const leaderDb = this.sqliteNodes.get(activeLeaderHop.node.id);
      const currentTerm = leaderDb.term;
      if (svc.config.termFencingEnabled && oldTerm < currentTerm) {
        trace.addHop({
          fromId: svc.id,
          toId: activeLeaderHop.node.id,
          edgeId: activeLeaderHop.edge.id,
          action: "TERM_FENCE_REJECT_409",
          protocol: "RAFT",
          status: "cached",
          latencyMs: 4,
          detail: `Fenced zombie leader write (term=${oldTerm} < current term=${currentTerm})`,
        });
        return { status: 409, body: { error: "Stale leader term fenced", stale_term: oldTerm, current_term: currentTerm } };
      }
      trace.addViolation("SPLIT_BRAIN_WRITE", `Accepted stale term=${oldTerm} write from partitioned old leader!`);
      return { status: 200, body: { key, split_brain_accepted: true, term: oldTerm } };
    }

    // PUT /v1/kv/:key
    if (req.method === "PUT" || req.method === "POST") {
      const value = req.body.value ?? "v1_data";
      const leaderDb = this.sqliteNodes.get(activeLeaderHop.node.id);
      const prev = leaderDb.get("SELECT version FROM kv_data WHERE k = ?", [key]).row;
      const nextVer = Number(prev?.version || 0) + 1;

      // Distinct followers exclude the active leader (which may be a promoted replica)
      const followers = replicaHops.filter((h) => h.node.id !== activeLeaderHop.node.id);
      const totalNodes = 1 + replicaHops.length;
      const quorumNeeded = Math.floor(totalNodes / 2) + 1;

      // Pre-check reachable followers when quorum writes are enabled so an uncommitted
      // write is never written/exposed on the leader when quorum cannot be met.
      const eligibleFollowers = [];
      const laggedFollowers = [];
      for (const rep of followers) {
        const repFault = this.getFault(rep.node.id);
        if (repFault.crashed || repFault.partitioned) continue;
        const lag = Number(rep.node.config.replicationLagMs || 0) + Number(repFault.latencyMs || 0);
        const isSync = Boolean(svc.config.quorumWrite || rep.node.config.syncReplication);
        if (!isSync && (lag > 0 || simOptions.dropAsyncReplication)) {
          laggedFollowers.push({ rep, lag });
          continue;
        }
        eligibleFollowers.push(rep);
      }

      if (svc.config.quorumWrite && 1 + eligibleFollowers.length < quorumNeeded) {
        const availableAcks = 1 + eligibleFollowers.length;
        trace.addHop({
          fromId: svc.id,
          toId: activeLeaderHop.node.id,
          edgeId: activeLeaderHop.edge.id,
          action: "QUORUM_FAILED_503",
          protocol: "RAFT",
          status: "error",
          latencyMs: 6,
          detail: `Aborted uncommitted write on ${activeLeaderHop.node.label}: only ${availableAcks}/${totalNodes} healthy nodes (need ${quorumNeeded})`,
        });
        return {
          status: 503,
          body: { error: `Quorum not met (${availableAcks}/${quorumNeeded})`, acks: availableAcks, quorum: quorumNeeded },
        };
      }

      const leaderWrite = leaderDb.run("INSERT OR REPLACE INTO kv_data (k, v, version, term) VALUES (?, ?, ?, ?)", [
        key,
        value,
        nextVer,
        leaderDb.term,
      ]);
      if (!leaderWrite.ok) {
        return { status: 500, body: { error: leaderWrite.error } };
      }
      trace.addHop({
        fromId: svc.id,
        toId: activeLeaderHop.node.id,
        edgeId: activeLeaderHop.edge.id,
        action: `WRITE_LEADER_V${nextVer}`,
        protocol: "SQL",
        status: "ok",
        latencyMs: 6,
        sql: `INSERT OR REPLACE INTO kv_data VALUES ('${key}', '${value}', ${nextVer}, ${leaderDb.term})`,
        detail: `Leader ${activeLeaderHop.node.label} wrote v${nextVer} (term=${leaderDb.term})`,
      });

      const ackedNodeIds = new Set([activeLeaderHop.node.id]);

      for (const { rep, lag } of laggedFollowers) {
        trace.addHop({
          fromId: activeLeaderHop.node.id,
          toId: rep.node.id,
          edgeId: rep.edge.id,
          action: "ASYNC_LAG_PENDING",
          protocol: "REPL",
          status: "warn",
          latencyMs: 2,
          detail: `Async replication to ${rep.node.label} lagging (${lag || 150}ms) — not durable on failover!`,
        });
      }

      for (const rep of eligibleFollowers) {
        const repDb = this.sqliteNodes.get(rep.node.id);
        const repWrite = repDb.run("INSERT OR REPLACE INTO kv_data (k, v, version, term) VALUES (?, ?, ?, ?)", [
          key,
          value,
          nextVer,
          leaderDb.term,
        ]);
        if (!repWrite.ok) continue;
        ackedNodeIds.add(rep.node.id);
        trace.addHop({
          fromId: activeLeaderHop.node.id,
          toId: rep.node.id,
          edgeId: rep.edge.id,
          action: "QUORUM_ACK",
          protocol: "RAFT",
          status: "ok",
          latencyMs: this.nodeLatency(rep.node.id, 5),
          detail: `${rep.node.label} replicated v${nextVer} (${ackedNodeIds.size}/${totalNodes})`,
        });
      }

      const acks = ackedNodeIds.size;
      if (svc.config.quorumWrite && acks < quorumNeeded) {
        // Roll back uncommitted leader version so reads never observe a failed quorum write
        if (prev) {
          leaderDb.run("UPDATE kv_data SET version = ? WHERE k = ?", [prev.version, key]);
        } else {
          leaderDb.run("DELETE FROM kv_data WHERE k = ?", [key]);
        }
        return { status: 503, body: { error: `Quorum not met (${acks}/${quorumNeeded})`, acks, quorum: quorumNeeded } };
      }
      return {
        status: 200,
        body: { key, value, version: nextVer, term: leaderDb.term, acks, quorum_met: acks >= quorumNeeded },
      };
    }

    // GET /v1/kv/:key
    const readMode = req.query.mode || client.config.readMode || "follower";
    let readHop = activeLeaderHop;
    const followers = replicaHops.filter((h) => h.node.id !== activeLeaderHop.node.id);
    if (readMode === "follower" && followers.length > 0) {
      const healthyRep = followers.find((h) => !this.getFault(h.node.id).crashed);
      if (healthyRep) readHop = healthyRep;
    }

    const readDb = this.sqliteNodes.get(readHop.node.id);
    const row = readDb.get("SELECT * FROM kv_data WHERE k = ?", [key]).row;
    trace.addHop({
      fromId: svc.id,
      toId: readHop.node.id,
      edgeId: readHop.edge.id,
      action: readMode === "strong" ? "READ_INDEX_STRONG" : "FOLLOWER_READ",
      protocol: "SQL",
      status: row ? "ok" : "warn",
      latencyMs: this.nodeLatency(readHop.node.id, 4),
      sql: `SELECT * FROM kv_data WHERE k = '${key}'`,
      detail: row
        ? `Read ${key}="${row.v}" (v${row.version}) from ${readHop.node.label}`
        : `${key} NOT FOUND on ${readHop.node.label}`,
    });

    return {
      status: row ? 200 : 404,
      body: row ? { key, value: row.v, version: row.version, term: row.term, served_by: readHop.node.id } : { error: "Key not found", served_by: readHop.node.id },
    };
  }
}

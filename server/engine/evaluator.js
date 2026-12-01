import { WorkspaceRuntime } from "./runtime.js";
import { getLevel } from "../levels/index.js";

/**
 * Evaluates all gamified challenges for a given level against the user's current canvas graph!
 * Runs each challenge in an isolated fresh WorkspaceRuntime (with real SQLite DBs) so tests are deterministic.
 */
export function evaluateLevelChallenges(levelId, graph) {
  const level = getLevel(levelId);
  const results = [];

  for (const ch of level.challenges) {
    const rt = new WorkspaceRuntime(graph, levelId);
    let outcome;
    try {
      outcome = runSingleChallenge(levelId, ch.id, rt);
    } catch (err) {
      outcome = {
        passed: false,
        summary: `Runtime error: ${err.message}`,
        hint: "Check that your components are wired properly and SQLite schemas are valid.",
        trace: null,
      };
    } finally {
      rt.closeAllSqlite();
    }
    results.push({
      id: ch.id,
      title: ch.title,
      description: ch.description,
      kind: ch.kind,
      ...outcome,
    });
  }

  const passedCount = results.filter((r) => r.passed).length;
  const totalCount = results.length;
  const stars =
    totalCount === 0
      ? 0
      : passedCount === totalCount
      ? 3
      : passedCount >= Math.ceil(totalCount * 0.66)
      ? 2
      : passedCount >= 1
      ? 1
      : 0;
  const xpEarned = Math.round((level.xpReward || 300) * (passedCount / Math.max(1, totalCount)));

  return {
    levelId,
    passedCount,
    totalCount,
    allPassed: passedCount === totalCount,
    stars,
    xpEarned,
    results,
  };
}

export function runSingleChallenge(levelId, challengeId, rt) {
  switch (levelId) {
    case "07-job-scheduler":
      return evalJobScheduler(challengeId, rt);
    case "08-rate-limiter":
      return evalRateLimiter(challengeId, rt);
    case "10-corpus-search":
      return evalCorpusSearch(challengeId, rt);
    case "11-chat-delivery":
      return evalChatDelivery(challengeId, rt);
    case "12-versioned-pastebin":
      return evalVersionedPastebin(challengeId, rt);
    case "13-live-log-streamer":
      return evalLiveLogStreamer(challengeId, rt);
    case "17-distributed-cache-routing":
      return evalDistributedCache(challengeId, rt);
    case "18-contention-reservations":
      return evalContentionReservations(challengeId, rt);
    case "19-metering-metrics-pipeline":
      return evalMeteringPipeline(challengeId, rt);
    case "20-multi-tenant-authz":
      return evalMultiTenantAuthz(challengeId, rt);
    case "21-durable-workflows":
      return evalDurableWorkflows(challengeId, rt);
    case "22-replicated-kv-store":
      return evalReplicatedKv(challengeId, rt);
    default:
      return evalSandbox(rt);
  }
}

/* ---------------- B01: Job Scheduler ---------------- */
function evalJobScheduler(cid, rt) {
  const dbNode = rt.topo.byType("database")[0];
  const db = dbNode ? rt.sqliteNodes.get(dbNode.id) : null;
  const qNode = rt.topo.byType("queue")[0];

  if (cid === "happy") {
    const tr = rt.sendRequest({ method: "POST", path: "/v1/jobs", body: { job_id: "job_ok", tenant_id: "t1", type: "resize" } });
    const row = db?.get("SELECT * FROM jobs WHERE id = 'job_ok'").row;
    const passed = tr.status < 300 && row?.status === "DONE";
    return {
      passed,
      summary: passed ? "Job persisted to SQLite and completed by worker (DONE)." : `Job ended in status=${row?.status || "missing"}.`,
      hint: "Ensure Client -> Job API -> SQLite & Queue -> Worker are all connected.",
      trace: tr,
    };
  }

  if (cid === "crash_worker") {
    const workers = rt.topo.byType("worker");
    const firstWorkerId = workers[0]?.id;
    const tr = rt.sendRequest({
      method: "POST",
      path: "/v1/jobs",
      body: { job_id: "job_crash", tenant_id: "t1", type: "encode" },
      simOptions: { crashWorkerId: firstWorkerId },
    });
    const row = db?.get("SELECT * FROM jobs WHERE id = 'job_crash'").row;
    const passed = row?.status === "DONE" && row?.lease_owner !== firstWorkerId;
    return {
      passed,
      summary: passed
        ? `Worker 1 crashed mid-job; lease expired and ${row.lease_owner} recovered & finished job_crash!`
        : `Job stuck (${row?.status}) after ${firstWorkerId} crashed!`,
      hint: "Set Queue leaseTimeoutMs > 0 (e.g. 2500), enable heartbeatEnabled on workers, and wire a 2nd Worker node from the Queue.",
      trace: tr,
    };
  }

  if (cid === "poison_dlq") {
    const tr = rt.sendRequest({
      method: "POST",
      path: "/v1/jobs",
      body: { job_id: "job_poison", tenant_id: "t1", type: "corrupt", poison: true },
    });
    const row = db?.get("SELECT * FROM jobs WHERE id = 'job_poison'").row;
    const dlqRow = db?.get("SELECT * FROM dlq_jobs WHERE job_id = 'job_poison'").row;
    const passed = row?.status === "DLQ" && Boolean(dlqRow);
    return {
      passed,
      summary: passed
        ? `Poison job stopped after ${row.attempts} attempts and moved safely into dlq_jobs.`
        : `Poison job did not reach DLQ (status=${row?.status}, dlq=${Boolean(dlqRow)}).`,
      hint: "Select the Queue node and enable `dlqEnabled: true` with `maxAttempts: 3`.",
      trace: tr,
    };
  }

  // Noisy tenant flood
  if (!qNode) {
    return { passed: false, summary: "No Queue node wired.", hint: "Wire a Queue node with mode = fair_tenant_queue.", trace: null };
  }
  for (let i = 1; i <= 8; i++) {
    rt.sendRequest({ method: "POST", path: "/v1/jobs", body: { job_id: `whale_${i}`, tenant_id: "team_whale" }, simOptions: { deferExecution: true } });
  }
  for (let i = 1; i <= 2; i++) {
    rt.sendRequest({ method: "POST", path: "/v1/jobs", body: { job_id: `small_${i}`, tenant_id: "team_small" }, simOptions: { deferExecution: true } });
  }
  const traceWrap = rt.sendRequest({ method: "POST", path: "/v1/jobs", body: { job_id: "small_3", tenant_id: "team_small" }, simOptions: { deferExecution: true } });
  const order = rt.drainJobQueue(qNode, db, { addHop() {}, addViolation() {} });
  const firstSmallPos = order.findIndex((o) => o.tenantId === "team_small");
  const passed = firstSmallPos !== -1 && firstSmallPos <= 3;
  return {
    passed,
    summary: passed
      ? `Fair queue ran team_small at slot #${firstSmallPos + 1} despite 8 whale jobs ahead!`
      : `team_small starved behind whale jobs (ran at slot #${firstSmallPos + 1})!`,
    hint: "Select the Queue node and switch `mode` from `fifo` to `fair_tenant_queue`.",
    trace: traceWrap,
  };
}

/* ---------------- B02: Rate Limiter ---------------- */
const MAX_EVAL_RATE_LIMIT = 50;

function evalRateLimiter(cid, rt) {
  const gws = rt.topo.byType("gateway");
  const cacheNode = rt.topo.byType("cache")[0];

  if (cid === "happy") {
    const limit = Number(gws[0]?.config.limitPerWindow ?? 3);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVAL_RATE_LIMIT) {
      return {
        passed: false,
        summary: `Invalid limitPerWindow=${limit} (must be an integer between 1 and ${MAX_EVAL_RATE_LIMIT}).`,
        hint: `Set Gateway \`limitPerWindow\` to a finite integer between 1 and ${MAX_EVAL_RATE_LIMIT} (e.g. 3).`,
        trace: null,
      };
    }
    let lastTr = null;
    let allowedCount = 0;
    for (let i = 0; i < limit + 1; i++) {
      lastTr = rt.sendRequest({ method: "POST", path: "/v1/check", headers: { "X-API-Key": "k_happy" }, body: { cost: 1 } });
      if (lastTr.status === 200) allowedCount++;
    }
    const passed = allowedCount === limit && lastTr.status === 429;
    return {
      passed,
      summary: passed ? `Allowed ${allowedCount}/${limit} requests and rejected #${limit + 1} with 429.` : `Allowed ${allowedCount}, final status=${lastTr?.status}.`,
      hint: "Enable `rateLimitEnabled` on the Gateway with `limitPerWindow: 3`.",
      trace: lastTr,
    };
  }

  if (cid === "race") {
    const limit = Number(gws[0]?.config.limitPerWindow ?? 3);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVAL_RATE_LIMIT) {
      return {
        passed: false,
        summary: `Invalid limitPerWindow=${limit} (must be an integer between 1 and ${MAX_EVAL_RATE_LIMIT}).`,
        hint: `Set Gateway \`limitPerWindow\` to a finite integer between 1 and ${MAX_EVAL_RATE_LIMIT} (e.g. 3).`,
        trace: null,
      };
    }
    // Drain down to 1 remaining token
    for (let i = 0; i < limit - 1; i++) {
      rt.sendRequest({ method: "POST", path: "/v1/check", headers: { "X-API-Key": "k_race" }, body: { cost: 1 }, simOptions: { gatewayId: gws[0]?.id } });
    }
    // Two gateways arrive simultaneously seeing 1 remaining token!
    const trA = rt.sendRequest({
      method: "POST",
      path: "/v1/check",
      headers: { "X-API-Key": "k_race" },
      body: { cost: 1 },
      simOptions: { gatewayId: gws[0]?.id, concurrentRaceSnapshot: 1 },
    });
    const trB = rt.sendRequest({
      method: "POST",
      path: "/v1/check",
      headers: { "X-API-Key": "k_race" },
      body: { cost: 1 },
      simOptions: { gatewayId: (gws[1] || gws[0])?.id, concurrentRaceSnapshot: 1 },
    });
    const bothAllowed = trA.status === 200 && trB.status === 200;
    const passed = !bothAllowed && (trA.status === 200 || trB.status === 200);
    return {
      passed,
      summary: passed
        ? "Atomic Redis Lua allowed exactly 1 of 2 racing gateways and returned 429 to the loser!"
        : "RACE OVERSHOOT! Both gateways saw remaining=1 and let both requests through!",
      hint: "Set Cache `mode: 'redis_lua_limiter'` and set Gateways to `rateLimitMode: 'atomic_token_bucket'`.",
      trace: trB,
    };
  }

  // Store unreachable failover
  if (cacheNode) rt.setFault(cacheNode.id, { crashed: true });
  const tr = rt.sendRequest({ method: "POST", path: "/v1/check", headers: { "X-API-Key": "k_down" }, body: { cost: 1 } });
  const passed = tr.status !== 500 && Boolean(tr.response?.degraded || tr.status === 503 || tr.status === 200) && tr.violations.length === 0;
  return {
    passed,
    summary: passed
      ? `Redis outage handled cleanly with explicit policy (status ${tr.status}, degraded=${Boolean(tr.response?.degraded)}).`
      : `Unhandled 500 crash when Redis went down!`,
    hint: "Configure Gateway `failPolicy` to `'fail_open'` (or `'fail_closed'` for strict endpoints).",
    trace: tr,
  };
}

/* ---------------- B03: Corpus Search ---------------- */
function evalCorpusSearch(cid, rt) {
  const shards = rt.topo.byType("worker").filter((w) => w.config.role === "search_shard");
  const shardB = shards.find((s) => s.config.shardId === "shard_b") || shards[1] || shards[0];

  if (cid === "happy") {
    const tr = rt.sendRequest({ method: "GET", path: "/v1/search", query: { q: "raft", k: 5 } });
    const passed = tr.status === 200 && (tr.response?.results?.length || 0) >= 1;
    return {
      passed,
      summary: passed ? `Found ${tr.response.results.length} matching doc(s) via scatter-gather.` : "Search returned no hits.",
      hint: "Connect Search Coordinator -> Search Shard workers.",
      trace: tr,
    };
  }

  if (cid === "slow_shard") {
    if (shardB) rt.setFault(shardB.id, { latencyMs: 400 });
    const tr = rt.sendRequest({ method: "GET", path: "/v1/search", query: { q: "hashing", k: 5 } });
    const lat = tr.response?.max_shard_latency_ms ?? 999;
    const passed = tr.status === 200 && lat < 180 && (tr.response?.results?.length || 0) >= 1;
    return {
      passed,
      summary: passed
        ? `Hedged request beat slow Shard B in ${lat}ms (< 180ms SLA)!`
        : `Tail latency blew SLA (${lat}ms > 180ms) waiting on slow Shard B!`,
      hint: "Wire a replica Worker with `shardId: 'shard_b'` and enable `hedgedRequestsEnabled: true` on Search Coordinator.",
      trace: tr,
    };
  }

  if (cid === "shard_crash") {
    if (shardB) rt.setFault(shardB.id, { crashed: true });
    const tr = rt.sendRequest({ method: "GET", path: "/v1/search", query: { q: "raft", k: 5 } });
    const passed = tr.status === 200 && (tr.response?.results?.length || 0) >= 1;
    return {
      passed,
      summary: passed ? "Survived Shard B crash via replica failover or graceful partial results!" : `Search failed (${tr.status}) when Shard B crashed!`,
      hint: "Add a replica for shard_b or enable `allowPartialResults: true` on Search Coordinator.",
      trace: tr,
    };
  }

  // NRT indexing
  const putTr = rt.sendRequest({
    method: "PUT",
    path: "/v1/documents",
    body: { doc_id: "doc_nrt", title: "Zanzibar Watermark", body: "Instant search indexing through async queue." },
  });
  const getTr = rt.sendRequest({ method: "GET", path: "/v1/search", query: { q: "zanzibar", k: 5 } });
  const passed = putTr.response?.async_indexed && (getTr.response?.results || []).some((r) => r.doc_id === "doc_nrt");
  return {
    passed,
    summary: passed ? "Document indexed asynchronously via Queue and immediately searchable!" : "Document was not indexed via an async Queue pipeline.",
    hint: "Wire Search Coordinator -> Queue (Index Stream) -> Search Shards for async near-real-time indexing.",
    trace: getTr,
  };
}

/* ---------------- B04: Chat Delivery ---------------- */
function evalChatDelivery(cid, rt) {
  const dbNode = rt.topo.byType("database")[0];
  const db = dbNode ? rt.sqliteNodes.get(dbNode.id) : null;

  if (cid === "happy") {
    const tr = rt.sendRequest({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: "c1", client_msg_id: "m1", sender: "alice", body: "hi" } });
    const passed = tr.status === 201 && tr.response?.seq === 1;
    return { passed, summary: passed ? "Message committed with seq=1." : "Message failed to persist.", hint: "Wire Client -> Gateway -> Chat Service -> SQLite.", trace: tr };
  }

  if (cid === "dedup") {
    rt.sendRequest({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: "c1", client_msg_id: "m_dup", sender: "alice", body: "hello" } });
    const tr2 = rt.sendRequest({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: "c1", client_msg_id: "m_dup", sender: "alice", body: "hello" } });
    const cnt = db?.get("SELECT COUNT(*) AS c FROM messages WHERE client_msg_id = 'm_dup'").row?.c || 0;
    const passed = cnt === 1 && tr2.response?.deduplicated === true;
    return {
      passed,
      summary: passed ? "Duplicate retry deduplicated cleanly (1 row in SQLite)." : `Duplicate message stored ${cnt} times!`,
      hint: "Enable `idempotencyEnabled: true` on Chat Service (and add UNIQUE constraint on `client_msg_id`).",
      trace: tr2,
    };
  }

  if (cid === "gap_catchup") {
    for (let i = 1; i <= 3; i++) {
      rt.sendRequest({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: "c_sync", client_msg_id: `ms_${i}`, sender: "bob", body: `msg ${i}` } });
    }
    const tr = rt.sendRequest({ method: "GET", path: "/v1/chat/sync", query: { conversation_id: "c_sync", after_seq: 0, reconnect: "true" } });
    const passed = (tr.response?.messages?.length || 0) === 3 && !tr.response?.gap_missed;
    return {
      passed,
      summary: passed ? "Reconnected client synced all 3 missed messages from store-as-truth!" : "Client lost messages during disconnect (gap_missed=true)!",
      hint: "Enable `gapCatchupOnReconnect: true` on the Chat Client node.",
      trace: tr,
    };
  }

  // Ordering
  const t1 = rt.sendRequest({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: "c_ord", client_msg_id: "o1", sender: "a", body: "first" } });
  const t2 = rt.sendRequest({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: "c_ord", client_msg_id: "o2", sender: "b", body: "second" } });
  const t3 = rt.sendRequest({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: "c_ord", client_msg_id: "o3", sender: "a", body: "third" } });
  const seqs = [t1.response?.seq, t2.response?.seq, t3.response?.seq];
  const passed = seqs[0] === 1 && seqs[1] === 2 && seqs[2] === 3;
  return { passed, summary: passed ? "Strict monotonic conversation sequence: [1, 2, 3]." : `Out-of-order seqs: ${JSON.stringify(seqs)}`, hint: "Use server-assigned monotonic sequence per conversation.", trace: t3 };
}

/* ---------------- B05: Versioned Pastebin ---------------- */
function evalVersionedPastebin(cid, rt) {
  if (cid === "happy") {
    const tr = rt.sendRequest({ method: "POST", path: "/v1/docs/versions", body: { doc_id: "d1", expected_version: 0, content: "tiny", simulated_bytes: 512 } });
    const passed = tr.status === 201 && tr.response?.storage_mode === "inline" && tr.response?.version === 1;
    return { passed, summary: passed ? "Small 512B doc stored inline as v1." : "Failed inline save.", hint: "Connect Client -> Docs API -> SQLite.", trace: tr };
  }

  if (cid === "offload") {
    const tr = rt.sendRequest({ method: "POST", path: "/v1/docs/versions", body: { doc_id: "d_big", content: "BIG_SPEC_DATA", simulated_bytes: 512000 } });
    const passed = tr.status === 201 && tr.response?.storage_mode === "blob" && Boolean(tr.response?.blob_key);
    return {
      passed,
      summary: passed ? `500KB payload offloaded to ${tr.response.blob_key}; SQLite holds only pointer!` : "500KB blob was stuffed inline into SQLite!",
      hint: "Add an Object Storage (`storage`) node, connect Docs API -> Object Storage, and keep inlineThresholdBytes <= 32768.",
      trace: tr,
    };
  }

  if (cid === "cas") {
    rt.sendRequest({ method: "POST", path: "/v1/docs/versions", body: { doc_id: "d_cas", expected_version: 0, content: "v1" } });
    rt.sendRequest({ method: "POST", path: "/v1/docs/versions", body: { doc_id: "d_cas", expected_version: 1, content: "v2_alice" } });
    const staleSave = rt.sendRequest({ method: "POST", path: "/v1/docs/versions", body: { doc_id: "d_cas", expected_version: 1, content: "v2_bob_stale" } });
    const passed = staleSave.status === 409;
    return {
      passed,
      summary: passed ? "Concurrent save with stale expected_version=1 cleanly rejected (409 Conflict)!" : "Stale concurrent save silently overwrote v2!",
      hint: "Enable `optimisticCasEnabled: true` on Docs API.",
      trace: staleSave,
    };
  }

  // CAS Dedup
  const s1 = rt.sendRequest({ method: "POST", path: "/v1/docs/versions", body: { doc_id: "d_dedup", content: "IDENTICAL_500KB_RFC", simulated_bytes: 512000 } });
  const s2 = rt.sendRequest({ method: "POST", path: "/v1/docs/versions", body: { doc_id: "d_dedup", content: "IDENTICAL_500KB_RFC", simulated_bytes: 512000 } });
  const passed = s1.response?.storage_mode === "blob" && s2.response?.deduplicated === true && s1.response?.blob_key === s2.response?.blob_key;
  return {
    passed,
    summary: passed ? `Revert/duplicate reused CAS blob ${s2.response.blob_key} (0 extra bytes stored)!` : "Duplicate blob was stored twice (no CAS dedup).",
    hint: "Set `contentAddressed: true` on the Object Storage node.",
    trace: s2,
  };
}

/* ---------------- B06: Live Log Streamer ---------------- */
function evalLiveLogStreamer(cid, rt) {
  if (cid === "happy") {
    const tr = rt.sendRequest({ method: "POST", path: "/v1/runs", body: { run_id: "r_ok", total_chunks: 6 } });
    const passed = tr.status === 202 && tr.response?.decoupled && tr.response?.emitted_chunks === 6;
    return { passed, summary: passed ? "Decoupled worker emitted all 6 chunks." : "Run not decoupled on worker.", hint: "Wire Runs API -> Build Worker.", trace: tr };
  }

  if (cid === "wifi_drop") {
    rt.sendRequest({
      method: "POST",
      path: "/v1/runs",
      body: { run_id: "r_drop", total_chunks: 10 },
      simOptions: { dropFromChunk: 5, dropToChunk: 10 },
    });
    const resumeTr = rt.sendRequest({
      method: "GET",
      path: "/v1/runs/r_drop/stream",
      headers: { "Last-Event-ID": "4" },
      query: { run_id: "r_drop" },
    });
    const passed = resumeTr.response?.replayed_count === 6 && !resumeTr.response?.lost_chunks;
    return {
      passed,
      summary: passed ? "Replayed all 6 missed chunks (5..10) seamlessly via Last-Event-ID!" : "Chunks 5..10 were permanently lost during Wi-Fi drop!",
      hint: "Add a Cache node with `mode: 'redis_stream'`, wire Runs API & Worker to it, set Gateway `streamingMode: 'resumable_stream'`, and Client `reconnectWithLastEventId: true`.",
      trace: resumeTr,
    };
  }

  // Cancel
  const tr = rt.sendRequest({
    method: "POST",
    path: "/v1/runs",
    body: { run_id: "r_cancel", total_chunks: 10 },
    simOptions: { cancelAtChunk: 4 },
  });
  const passed = tr.response?.cancelled === true && tr.response?.emitted_chunks < 6;
  return {
    passed,
    summary: passed ? `Active cancel aborted worker at chunk ${tr.response.emitted_chunks}/10!` : `Worker ignored cancel and burned all ${tr.response?.emitted_chunks}/10 chunks!`,
    hint: "Enable `activeCancelCheck: true` on the Build Worker node.",
    trace: tr,
  };
}

/* ---------------- B07: Distributed Cache & Routing ---------------- */
function evalDistributedCache(cid, rt) {
  if (cid === "happy") {
    const t1 = rt.sendRequest({ method: "GET", path: "/v1/kv/prompt_prefix_1" });
    const t2 = rt.sendRequest({ method: "GET", path: "/v1/kv/prompt_prefix_1" });
    const passed = t1.response?.cache_status === "MISS" && (t2.response?.cache_status === "HIT_L2" || t2.response?.cache_status === "HIT_L1");
    return { passed, summary: passed ? `Cold MISS followed by ${t2.response.cache_status}!` : "Cache did not populate/hit.", hint: "Connect Cache Proxy -> Cache Shards & Origin SQLite.", trace: t2 };
  }

  if (cid === "stampede") {
    const tr = rt.sendRequest({
      method: "GET",
      path: "/v1/kv/hotkey_viral",
      simOptions: { concurrentStampede: 10 },
    });
    const passed = tr.response?.origin_reads === 1;
    return {
      passed,
      summary: passed ? "Singleflight coalesced 10 concurrent misses into 1 Origin SQLite read!" : `STAMPEDE! All ${tr.response?.origin_reads} concurrent misses slammed SQLite!`,
      hint: "Enable `singleflightEnabled: true` on Cache Proxy.",
      trace: tr,
    };
  }

  if (cid === "shard_death") {
    const proxySvc = rt.topo.byType("service")[0];
    const connectedCaches = proxySvc ? rt.downstream(proxySvc.id, ["cache"]).map((h) => h.node) : [];
    const l2s = connectedCaches.filter((c) => c.config.mode !== "l1_microcache");
    const l1s = connectedCaches.filter((c) => c.config.mode === "l1_microcache");
    if (l2s.length < 2) {
      return {
        passed: false,
        summary: `Need at least 2 reachable L2 cache shards connected to Cache Proxy (found ${l2s.length}).`,
        hint: "Wire at least 2 L2 Cache Shards from Cache Proxy and set `routingStrategy` to `'consistent_hash_bounded'`.",
        trace: null,
      };
    }
    for (let i = 0; i < 12; i++) {
      rt.sendRequest({ method: "GET", path: `/v1/kv/item_${i}` });
    }
    // Crash one warmed L2 shard, and clear L1 so we measure genuine surviving L2 shard hits.
    const warmedShard = l2s.findLast((s) => (rt.cacheNodes.get(s.id)?.kv.size || 0) > 0) || l2s[l2s.length - 1];
    rt.setFault(warmedShard.id, { crashed: true });
    for (const l1 of l1s) rt.cacheNodes.get(l1.id)?.kv.clear();
    let hits = 0;
    let lastTr = null;
    for (let i = 0; i < 12; i++) {
      lastTr = rt.sendRequest({ method: "GET", path: `/v1/kv/item_${i}` });
      if (lastTr.response?.cache_status === "HIT_L2") hits++;
    }
    const passed = hits >= 6;
    return {
      passed,
      summary: passed ? `Consistent hashing preserved ${hits}/12 cached L2 keys after Shard death!` : `Modulo remap flushed cache: only ${hits}/12 L2 keys survived shard crash!`,
      hint: "Set Router & Cache Proxy `routingStrategy` to `'consistent_hash_bounded'`.",
      trace: lastTr,
    };
  }

  // Hot-key L1 shield
  rt.sendRequest({ method: "GET", path: "/v1/kv/hotkey_viral" });
  const tr2 = rt.sendRequest({ method: "GET", path: "/v1/kv/hotkey_viral" });
  const passed = tr2.response?.cache_status === "HIT_L1";
  return {
    passed,
    summary: passed ? "Viral hot key served directly from L1 micro-cache (HIT_L1)!" : `Hot key still hammered L2 (${tr2.response?.cache_status}).`,
    hint: "Add a Cache node with `mode: 'l1_microcache'` wired from Cache Proxy.",
    trace: tr2,
  };
}

/* ---------------- B08: Contention & Reservations ---------------- */
function evalContentionReservations(cid, rt) {
  if (cid === "happy") {
    const h = rt.sendRequest({ method: "POST", path: "/v1/holds", body: { item_id: "seat_A12", owner_id: "u1" } });
    const c = rt.sendRequest({
      method: "POST",
      path: `/v1/holds/${h.response?.hold_id}/confirm`,
      headers: { "X-Fencing-Token": String(h.response?.fencing_token ?? "") },
      body: { hold_id: h.response?.hold_id, fencing_token: h.response?.fencing_token },
    });
    const passed = h.status === 201 && c.status === 200 && c.response?.status === "CONFIRMED";
    return { passed, summary: passed ? "Seat A12 held and confirmed cleanly." : "Hold/confirm failed.", hint: "Connect Client -> Gateway -> Reservation API -> SQLite.", trace: c };
  }

  if (cid === "flash_sale") {
    let winners = 0;
    let shedAtEdge = 0;
    let lastTr = null;
    for (let i = 1; i <= 10; i++) {
      lastTr = rt.sendRequest({
        method: "POST",
        path: "/v1/holds",
        body: { item_id: "seat_A12", owner_id: `buyer_${i}` },
        simOptions: { flashSaleRank: i },
      });
      if (lastTr.status === 201) winners++;
      if (lastTr.response?.shedAtEdge) shedAtEdge++;
    }
    const passed = winners === 1 && shedAtEdge >= 4;
    return {
      passed,
      summary: passed
        ? `Exactly 1 buyer won seat_A12; Waiting Room shielded DB by shedding ${shedAtEdge}/10 flash-sale requests at edge!`
        : `Winners=${winners}, edge-shed=${shedAtEdge} (DB took the full flash-sale spike!).`,
      hint: "Enable `waitingRoomEnabled: true` (capacity 4) on the Edge Gateway.",
      trace: lastTr,
    };
  }

  if (cid === "dup_confirm") {
    const h = rt.sendRequest({ method: "POST", path: "/v1/holds", body: { item_id: "seat_A12", owner_id: "u1" } });
    rt.sendRequest({ method: "POST", path: `/v1/holds/${h.response?.hold_id}/confirm`, body: { hold_id: h.response?.hold_id } });
    const c2 = rt.sendRequest({ method: "POST", path: `/v1/holds/${h.response?.hold_id}/confirm`, body: { hold_id: h.response?.hold_id } });
    const passed = c2.status === 200 && c2.response?.deduplicated === true;
    return {
      passed,
      summary: passed ? "Duplicate payment confirmation returned idempotent 200 (0 double-charge)!" : "Duplicate confirm webhook double-charged the customer!",
      hint: "Enable `idempotencyEnabled: true` on Reservation API.",
      trace: c2,
    };
  }

  // Zombie GC pause fencing token
  const hA = rt.sendRequest({ method: "POST", path: "/v1/holds", body: { item_id: "seat_A12", owner_id: "holder_A" } });
  const hB = rt.sendRequest({ method: "POST", path: "/v1/holds", body: { item_id: "seat_A12", owner_id: "holder_B", expire_previous: true } });
  // Holder A wakes up from GC pause and tries to confirm with stale fencing token!
  const zombieConfirm = rt.sendRequest({
    method: "POST",
    path: `/v1/holds/${hA.response?.hold_id}/confirm`,
    headers: { "X-Fencing-Token": String(hA.response?.fencing_token) },
    body: { hold_id: hA.response?.hold_id, fencing_token: hA.response?.fencing_token },
  });
  const passed = hB.response?.fencing_token > hA.response?.fencing_token && zombieConfirm.status === 409;
  return {
    passed,
    summary: passed
      ? `SQLite fenced out paused Holder A (token ${hA.response.fencing_token} < ${hB.response.fencing_token}) with 409!`
      : `ZOMBIE OVERWRITE! Paused Holder A corrupted Holder B's reservation!`,
    hint: "Enable `fencingTokensEnabled: true` on Reservation API AND `fencingEnforced: true` on Inventory SQLite.",
    trace: zombieConfirm,
  };
}

/* ---------------- B09: Metering & Metrics Pipeline ---------------- */
function evalMeteringPipeline(cid, rt) {
  const dbNode = rt.topo.byType("database")[0];
  const db = dbNode ? rt.sqliteNodes.get(dbNode.id) : null;

  if (cid === "happy") {
    const tr = rt.sendRequest({ method: "POST", path: "/v1/usage", body: { event_id: "ev_1", org_id: "org_acme", tokens: 1000, cost_cents: 10 } });
    const rollup = db?.get("SELECT * FROM dashboard_rollups WHERE org_id = 'org_acme'").row;
    const passed = tr.status < 300 && rollup?.total_cost_cents === 10;
    return { passed, summary: passed ? "Usage event metered into rollup (10¢)." : "Rollup missing.", hint: "Wire Client -> Metering Ingest -> SQLite.", trace: tr };
  }

  if (cid === "dup_storm") {
    let lastTr = null;
    for (let retry = 0; retry < 3; retry++) {
      for (let i = 1; i <= 3; i++) {
        lastTr = rt.sendRequest({
          method: "POST",
          path: "/v1/usage",
          body: { event_id: `usage:req_${i}:v1`, org_id: "org_retry", tokens: 500, cost_cents: 10 },
        });
      }
    }
    const rollup = db?.get("SELECT total_cost_cents FROM dashboard_rollups WHERE org_id = 'org_retry'").row;
    const passed = rollup?.total_cost_cents === 30;
    return {
      passed,
      summary: passed ? "Exact billing! 3x retry storm billed exactly 30¢ (0 double-billing)." : `OVERBILLED! Customer charged ${rollup?.total_cost_cents}¢ instead of 30¢!`,
      hint: "Enable `idempotencyEnabled: true` on Metering Ingest AND `uniqueDedupIndex: true` on Billing SQLite.",
      trace: lastTr,
    };
  }

  // Sealed invoice + late event
  rt.sendRequest({ method: "POST", path: "/v1/usage", body: { event_id: "ev_s1", org_id: "org_seal", tokens: 1000, cost_cents: 50 } });
  rt.sendRequest({ method: "POST", path: "/v1/invoices/seal", body: { org_id: "org_seal" } });
  const lateTr = rt.sendRequest({
    method: "POST",
    path: "/v1/usage",
    body: { event_id: "ev_late", org_id: "org_seal", tokens: 400, cost_cents: 20, late_after_cutoff: true },
  });
  const inv = db?.get("SELECT * FROM invoice_ledger WHERE org_id = 'org_seal'").row;
  const passed = inv?.total_cost_cents === 50 && inv?.adjustment_cents === 20;
  return {
    passed,
    summary: passed
      ? "Sealed invoice stayed immutable at 50¢; late 20¢ event recorded in adjustment_cents!"
      : `Sealed invoice was mutated (total=${inv?.total_cost_cents}¢, adj=${inv?.adjustment_cents}¢)!`,
    hint: "Enable `immutableInvoiceLedger: true` on Metering Ingest.",
    trace: lateTr,
  };
}

/* ---------------- B10: Multi-Tenant AuthZ ---------------- */
function evalMultiTenantAuthz(cid, rt) {
  if (cid === "happy") {
    const tr = rt.sendRequest({ method: "POST", path: "/v1/authz/check", body: { subject: "user:alice", object: "doc:secret" } });
    const passed = tr.status === 200 && tr.response?.allowed === true;
    return { passed, summary: passed ? "Inherited access resolved: alice -> team:eng -> folder:roadmap -> doc:secret." : "Access check failed.", hint: "Connect Workspace App -> AuthZ API -> Tuple Store SQLite.", trace: tr };
  }

  if (cid === "revoke_zookie") {
    rt.sendRequest({ method: "POST", path: "/v1/authz/check", body: { subject: "user:alice", object: "doc:secret" } });
    rt.sendRequest({ method: "POST", path: "/v1/authz/revoke", body: { object: "team:eng", relation: "member", subject: "user:alice" } });
    const after = rt.sendRequest({ method: "POST", path: "/v1/authz/check", body: { subject: "user:alice", object: "doc:secret" } });
    const passed = after.status === 200 && after.response?.allowed === false;
    return {
      passed,
      summary: passed ? "Zookie revision watermark bypassed stale cache and immediately denied Alice!" : "SECURITY VIOLATION: Stale cache still returned allowed=true after revocation!",
      hint: "Enable Client `passMinRevisionZookie: true`, AuthZ API `authzEnforcement: 'zookie_watermark'`, and Tuple Store `watermarkEnabled: true`.",
      trace: after,
    };
  }

  if (cid === "search_acl") {
    rt.sendRequest({ method: "POST", path: "/v1/authz/revoke", body: { object: "team:eng", relation: "member", subject: "user:alice" } });
    const tr = rt.sendRequest({ method: "POST", path: "/v1/authz/search", body: { subject: "user:alice" } });
    const ids = (tr.response?.docs || []).map((d) => d.doc_id);
    const passed = !ids.includes("doc:secret") && ids.includes("doc:public");
    return {
      passed,
      summary: passed ? "Zero-reindex query-time ACL hid doc:secret while returning doc:public!" : `SEARCH LEAK! Alice still saw: ${ids.join(", ")}`,
      hint: "Enable `zeroReindexAcl: true` on the AuthZ Tuple Store.",
      trace: tr,
    };
  }

  // Fail closed
  const azNode = rt.topo.byType("authz")[0] || rt.topo.byType("database")[0];
  if (azNode) rt.setFault(azNode.id, { crashed: true });
  const tr = rt.sendRequest({ method: "POST", path: "/v1/authz/check", body: { subject: "user:alice", object: "doc:secret" } });
  const passed = tr.status === 403 && tr.response?.allowed === false;
  return {
    passed,
    summary: passed ? "AuthZ failed CLOSED (403) when Tuple Store crashed!" : "CRITICAL LEAK: AuthZ failed OPEN during outage!",
    hint: "Set `authzFailClosed: true` on AuthZ API.",
    trace: tr,
  };
}

/* ---------------- B11: Durable Workflows ---------------- */
function evalDurableWorkflows(cid, rt) {
  if (cid === "happy") {
    const tr = rt.sendRequest({ method: "POST", path: "/v1/workflows", body: { workflow_id: "wf_ok" } });
    const passed = tr.response?.status === "COMPLETED" && tr.response?.external_charges === 1;
    return { passed, summary: passed ? "All 3 steps completed and checkpointed in SQLite." : "Workflow did not complete.", hint: "Wire Client -> Workflow Engine -> SQLite & Workers.", trace: tr };
  }

  if (cid === "crash_side_effect") {
    const tr = rt.sendRequest({
      method: "POST",
      path: "/v1/workflows",
      body: { workflow_id: "wf_crash_se" },
      simOptions: { crashAfterSideEffectStep: "charge_card" },
    });
    const passed = tr.response?.status === "COMPLETED" && tr.response?.external_charges === 1;
    return {
      passed,
      summary: passed
        ? "Survived crash-after-side-effect: wf:seq idempotency key prevented double-charge (charges=1)!"
        : `DOUBLE CHARGE! External charge_card fired ${tr.response?.external_charges} times!`,
      hint: "Enable `stepCheckpointEnabled: true` & `externalIdempotencyEnabled: true` on Workflow Worker and Stripe Payment API.",
      trace: tr,
    };
  }

  // Saga compensation
  const tr = rt.sendRequest({
    method: "POST",
    path: "/v1/workflows",
    body: { workflow_id: "wf_saga" },
    simOptions: { failStep: "ship_order" },
  });
  const comp = tr.response?.compensated || [];
  const extRefunds = Number(tr.response?.external_refunds || 0);
  const passed = tr.response?.status === "COMPENSATED" && comp[0] === "refund_card" && comp[1] === "release_inventory" && extRefunds >= 1;
  return {
    passed,
    summary: passed ? "Saga ran compensations in exact reverse order and issued external refund_card!" : "Failed step left uncompensated side-effects!",
    hint: "Enable `sagaCompensationEnabled: true` on Workflow Engine and ensure the external Payment API worker is wired and healthy.",
    trace: tr,
  };
}

/* ---------------- B12: Replicated KV Store ---------------- */
function evalReplicatedKv(cid, rt) {
  const primary = rt.topo.byType("database").find((d) => d.config.role === "primary") || rt.topo.byType("database")[0];

  if (cid === "happy") {
    const p = rt.sendRequest({ method: "PUT", path: "/v1/kv/cfg", body: { key: "cfg", value: "alpha" } });
    const g = rt.sendRequest({ method: "GET", path: "/v1/kv/cfg", query: { mode: "strong" } });
    const passed = p.status === 200 && g.response?.value === "alpha";
    return { passed, summary: passed ? "Write committed and read back cleanly." : "KV put/get failed.", hint: "Connect Client -> KV Coordinator -> Primary SQLite.", trace: g };
  }

  if (cid === "primary_death") {
    rt.sendRequest({
      method: "PUT",
      path: "/v1/kv/durable_k",
      body: { key: "durable_k", value: "must_survive" },
      simOptions: { dropAsyncReplication: true },
    });
    if (primary) rt.setFault(primary.id, { crashed: true });
    const after = rt.sendRequest({ method: "GET", path: "/v1/kv/durable_k", query: { mode: "strong" } });
    const passed = after.status === 200 && after.response?.value === "must_survive";
    return {
      passed,
      summary: passed ? "Quorum-replicated write survived sudden Primary crash on promoted Replica!" : "DATA LOSS! Async acknowledged write vanished when Primary died!",
      hint: "Enable `quorumWrite: true` on KV Coordinator and `syncReplication: true` on Replicas.",
      trace: after,
    };
  }

  if (cid === "split_brain") {
    if (primary) rt.setFault(primary.id, { crashed: true });
    // Trigger failover to Term 2
    rt.sendRequest({ method: "PUT", path: "/v1/kv/sb", body: { key: "sb", value: "new_leader_val" } });
    const zombie = rt.sendRequest({
      method: "PUT",
      path: "/v1/kv/sb",
      body: { key: "sb", value: "stale_zombie_val", term: 1 },
      simOptions: { zombieLeaderWrite: true },
    });
    const passed = zombie.status === 409;
    return {
      passed,
      summary: passed ? "Term fencing rejected partitioned old Term 1 leader with 409!" : "SPLIT-BRAIN! Stale Term 1 leader overwrote Term 2 data!",
      hint: "Enable `termFencingEnabled: true` on KV Coordinator.",
      trace: zombie,
    };
  }

  // Stale follower read
  rt.sendRequest({ method: "PUT", path: "/v1/kv/fresh", body: { key: "fresh", value: "v1_old" } });
  // Simulate replica lag on second write
  const replicas = rt.topo.byType("database").filter((d) => d.id !== primary?.id);
  for (const r of replicas) rt.setFault(r.id, { latencyMs: 300 });
  rt.sendRequest({
    method: "PUT",
    path: "/v1/kv/fresh",
    body: { key: "fresh", value: "v2_latest" },
    simOptions: { dropAsyncReplication: true },
  });
  const readTr = rt.sendRequest({ method: "GET", path: "/v1/kv/fresh" });
  const passed = readTr.status === 200 && readTr.response?.value === "v2_latest";
  return {
    passed,
    summary: passed ? "Strong ReadIndex returned linearizable v2_latest despite lagging follower!" : `STALE READ! Got "${readTr.response?.value}" instead of "v2_latest"!`,
    hint: "Set Client `readMode: 'strong'` (or enable synchronous quorum replication).",
    trace: readTr,
  };
}

function evalSandbox(rt) {
  const postTr = rt.sendRequest({
    method: "POST",
    path: "/v1/notes",
    body: { author: "builder", title: "Test", body: "Hello SQLite" },
  });
  const getTr = rt.sendRequest({ method: "GET", path: "/v1/notes" });
  const passed = postTr.status === 201 && getTr.status === 200 && (getTr.response?.rows?.length || 0) >= 1;
  return {
    passed,
    summary: passed ? `Wrote & read ${getTr.response.rows.length} row(s) through your custom SQLite schema!` : "Check wiring: Client -> REST Service -> SQLite DB.",
    hint: "Connect Client -> REST Service -> SQLite DB and ensure your SQLite schema has at least one table.",
    trace: postTr,
  };
}

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ALL_LEVELS } from "../server/levels/index.js";
import { createAppServer } from "../server/index.js";
import { WorkspaceRuntime, PROBE_ACTIONS } from "../server/engine/runtime.js";
import { NODE_CATALOG, NODE_W, NODE_H, SAFE_INSETS, safeViewRect, computeFitView, nodesBounds, instantiateStamp, stampOrigin } from "../public/canvas.js";
import { describeConnection, buildNodePipeline } from "../public/learn.js";
import { STAMPS, stampUnlocked, stampLockHint, resolveStamp } from "../public/backpack.js";
import { chaosStripHtml, pipelineHtml, tinkerStripHtml, TINKER_ACTIONS } from "../public/inspector.js";

const levelByCode = (code) => ALL_LEVELS.find((l) => l.code === code);
const TYPES = NODE_CATALOG.map((t) => t.type);

async function withServer(fn) {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, ws) => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(ws ? { "X-Workspace-Id": ws } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  try {
    await fn({ call });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------------------------------------------------------------- Part A

test("fitToView centres the board inside the safe rect: nothing behind the rail, tool pill or dock", () => {
  assert.deepEqual(SAFE_INSETS, { left: 96, right: 24, top: 74, bottom: 76 });
  // 1440×900 studio: stage = 1440 − drawer clamp(372, 30vw, 468) wide, 900 − 52px topbar tall.
  const rect = { width: 1440 - Math.min(468, Math.max(372, 1440 * 0.3)), height: 848 };
  const safe = safeViewRect(rect);
  assert.deepEqual(safe, { left: 96, top: 74, right: rect.width - 24, bottom: rect.height - 76 });

  for (const level of ALL_LEVELS) {
    for (const g of [level.starterGraph, level.solutionGraph].filter(Boolean)) {
      const fit = computeFitView(rect, nodesBounds(g.nodes));
      assert.ok(fit.zoom >= 0.3 && fit.zoom <= 1.12);
      for (const n of g.nodes) {
        const x1 = fit.pan.x + n.x * fit.zoom;
        const y1 = fit.pan.y + n.y * fit.zoom;
        const where = `${level.code} ${n.id}`;
        assert.ok(x1 >= safe.left - 0.01, `${where} left edge ${x1.toFixed(1)} is behind the rail`);
        assert.ok(x1 + NODE_W * fit.zoom <= safe.right + 0.01, `${where} overflows the right gutter`);
        assert.ok(y1 >= safe.top - 0.01, `${where} sits under the tool pill`);
        assert.ok(y1 + NODE_H * fit.zoom <= safe.bottom + 0.01, `${where} sits under the live dock`);
      }
      // Centred: equal slack on both sides of the safe rect.
      const b = nodesBounds(g.nodes);
      const left = fit.pan.x + b.x1 * fit.zoom - safe.left;
      const right = safe.right - (fit.pan.x + b.x2 * fit.zoom);
      assert.ok(Math.abs(left - right) < 0.01, `${level.code} is not centred (${left.toFixed(1)} vs ${right.toFixed(1)})`);
    }
  }
  // B01 still opens at ~100%.
  const b01 = computeFitView(rect, nodesBounds(levelByCode("B01").starterGraph.nodes));
  assert.ok(b01.zoom >= 0.96 && b01.zoom <= 1.12, `B01 zoom ${b01.zoom}`);
  // Empty board: 100%, origin just inside the safe rect.
  assert.deepEqual(computeFitView(rect, null).pan, { x: 120, y: 98 });
  assert.equal(computeFitView(rect, null).zoom, 1);

  // focusNode must use the minimal pan (never re-centre a node that is already in the safe rect).
  const src = fs.readFileSync(new URL("../public/canvas.js", import.meta.url), "utf8");
  const focus = src.slice(src.indexOf("  focusNode(id) {"), src.indexOf("  applyTransform() {"));
  assert.match(focus, /safeViewRect\(/);
  assert.match(focus, /if \(Math\.abs\(dx\) < 0\.5 && Math\.abs\(dy\) < 0\.5\) return;/);
});

test("the sticky Chaos bar is one row: Crash · Slow ▾ · Partition · Pause, with the slider owned by Slow", () => {
  const off = chaosStripHtml({ crashed: false, latencyMs: 0, pausedMs: 0, partitioned: false });
  const pills = [...off.matchAll(/data-quick-fault="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(pills, ["crash", "slow", "partition", "pause"]);
  assert.equal((off.match(/class="chaos-pill/g) || []).length, 4, "no separate `ms ▾` pill");
  assert.doesNotMatch(off, /data-latency-toggle|chaos-more/);
  assert.match(off, /data-quick-fault="slow"[^>]*aria-expanded="false"[^>]*aria-controls="insp-latency-row"/);
  assert.match(off, /data-latency-row hidden/);
  assert.match(off, />Pause</);

  const on = chaosStripHtml({ latencyMs: 400 });
  assert.match(on, /chaos-pill is-warn" data-quick-fault="slow"[^>]*aria-expanded="true"/);
  assert.doesNotMatch(on, /data-latency-row hidden/);
  assert.match(on, /\+400ms/);

  const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.chaos-strip, \.tinker-strip \{[^}]*flex-wrap: nowrap/);
});

test("Blank resets the learning loop, failure marks and the Mission scroll position", () => {
  const app = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  // Every load — Blank, Reset, Reference, level switch — clears the loop ticks, revealed hints and fail marker.
  const load = app.slice(app.indexOf("async function loadLevel("), app.indexOf("// ---------------------------------------------------------------- component rail"));
  assert.match(load, /canvas\.clearFailMark\(\);/);
  assert.match(load, /\n  appState\.loop = \{\};\n  appState\.reveals = \{\};\n  if \(switching\) \{/);
  assert.doesNotMatch(app, /failingNodeIds/);
  assert.match(app, /if \(variant === "blank" \|\| switching\) \{[\s\S]{0,200}pane\.scrollTop = 0;/);
});

// ---------------------------------------------------------------- B1 constraint-guided wiring

test("describeConnection: valid layering gets a role hint, anti-patterns get a reason", () => {
  assert.deepEqual(describeConnection("service", "database"), { valid: true, roleHint: "+ Persist SQL", defaultLabel: "SQL", reason: "" });
  assert.deepEqual(describeConnection("service", "cache"), { valid: true, roleHint: "+ Read-through cache", defaultLabel: "Cache", reason: "" });
  assert.deepEqual(describeConnection("client", "database"), { valid: false, roleHint: "Route via API", defaultLabel: "", reason: "Clients talk to an API or Gateway, not directly to SQLite." });
  const back = describeConnection("database", "client");
  assert.equal(back.valid, false);
  assert.equal(back.roleHint, "Route via API");
  assert.ok(back.reason.length > 10);
  assert.equal(describeConnection("queue", "worker").valid, true);
  assert.equal(describeConnection("queue", "service").roleHint, "Workers pull");
  assert.equal(describeConnection("cache", "service").roleHint, "Reverse the wire");
  assert.equal(describeConnection("gateway", "database").valid, false);
  assert.equal(describeConnection("nope", "service").valid, false);

  // Total over the 9×9 type matrix, always well-formed, and short enough for the on-canvas pill.
  for (const a of TYPES) {
    for (const b of TYPES) {
      const d = describeConnection(a, b);
      assert.equal(typeof d.valid, "boolean");
      assert.ok(d.roleHint && d.roleHint.length <= 24, `${a}->${b} hint "${d.roleHint}"`);
      if (d.valid) assert.ok(d.defaultLabel && !d.reason, `${a}->${b}`);
      else assert.ok(d.reason && d.reason.length <= 84 && !d.defaultLabel, `${a}->${b} reason "${d.reason}"`);
    }
  }
  // Every wire of every starter and reference design respects the layering it teaches.
  for (const level of ALL_LEVELS) {
    for (const g of [level.starterGraph, level.solutionGraph].filter(Boolean)) {
      const typeOf = new Map(g.nodes.map((n) => [n.id, n.type]));
      for (const e of g.edges) {
        const d = describeConnection(typeOf.get(e.from), typeOf.get(e.to));
        assert.ok(d.valid, `${level.code} ${e.from}>${e.to} (${typeOf.get(e.from)}→${typeOf.get(e.to)}) flagged: ${d.reason}`);
      }
    }
  }
});

// ---------------------------------------------------------------- B2 execution pipeline

const labels = (steps) => steps.filter((s) => s.state === "on").map((s) => `${s.n}. ${s.label}`);
const pipelineOf = (code, nodeId, variant = "solutionGraph") => {
  const g = levelByCode(code)[variant];
  return buildNodePipeline(g.nodes.find((n) => n.id === nodeId), g);
};

test("buildNodePipeline: ordered steps from role, config and wiring", () => {
  assert.deepEqual(labels(pipelineOf("B01", "api")), ["1. Idempotency Check", "2. Persist SQLite", "3. Enqueue Fair Queue"]);
  assert.deepEqual(labels(pipelineOf("B10", "api")), ["1. Zookie Watermark", "2. Decision Cache", "3. Tuple Graph Eval"]);
  assert.deepEqual(labels(pipelineOf("B08", "api")), ["1. Idempotency", "2. Monotonic Fence", "3. Atomic Hold SQL"]);
  assert.deepEqual(labels(pipelineOf("B02", "gw1")), ["1. Ingress", "2. Rate Limit (Lua)", "3. Route Upstream"]);

  // A gateway with every stage on: 1. Ingress → 2. Rate Limit (Lua) → 3. Waiting Room → 4. Route Upstream.
  const gw = { id: "g", type: "gateway", config: { rateLimitEnabled: true, rateLimitMode: "atomic_token_bucket", waitingRoomEnabled: true } };
  assert.deepEqual(labels(buildNodePipeline(gw, { nodes: [gw], edges: [] })), ["1. Ingress", "2. Rate Limit (Lua)", "3. Waiting Room", "4. Route Upstream"]);

  // Naive B01 starter: idempotency is an optional step that is OFF, and numbering skips it.
  const naive = pipelineOf("B01", "api", "starterGraph");
  const idem = naive.find((s) => s.id === "idempotency");
  assert.equal(idem.state, "off");
  assert.equal(idem.kind, "toggle");
  assert.equal(idem.n, null);
  assert.deepEqual(idem.patch, { idempotencyEnabled: true });
  assert.deepEqual(labels(naive), ["1. Persist SQLite", "2. Enqueue FIFO Queue"]);

  // Clicking the block = applying its patch: the step snaps solid into the same slot.
  const g = structuredClone(levelByCode("B01").starterGraph);
  const api = g.nodes.find((n) => n.id === "api");
  Object.assign(api.config, idem.patch);
  const after = buildNodePipeline(api, g);
  assert.deepEqual(after.map((s) => s.id), naive.map((s) => s.id), "order never changes");
  assert.deepEqual(labels(after), ["1. Idempotency Check", "2. Persist SQLite", "3. Enqueue FIFO Queue"]);
  assert.deepEqual(after[0].patch, { idempotencyEnabled: false }, "an active optional step toggles back off");

  // Unwired dependencies are `missing`, never silently dropped.
  const lone = { id: "s", type: "service", config: { role: "job_api" } };
  const alone = buildNodePipeline(lone, { nodes: [lone], edges: [] });
  assert.deepEqual(alone.map((s) => s.state), ["off", "missing", "missing"]);

  // Gateway toggles carry the full patch for the real runtime knobs.
  const bare = { id: "g2", type: "gateway", config: {} };
  const rl = buildNodePipeline(bare, { nodes: [bare], edges: [] }).find((s) => s.id === "rate_limit");
  assert.deepEqual(rl.patch, { rateLimitEnabled: true, rateLimitMode: "atomic_token_bucket" });

  // Every service role and every gateway in every level yields a non-empty, consistently numbered pipeline;
  // every reference design has no `missing` step.
  for (const level of ALL_LEVELS) {
    for (const [variant, g] of [["starter", level.starterGraph], ["solution", level.solutionGraph]]) {
      if (!g) continue;
      for (const n of g.nodes) {
        const steps = buildNodePipeline(n, g);
        if (n.type !== "gateway" && n.type !== "service") {
          assert.deepEqual(steps, []);
          continue;
        }
        assert.ok(steps.length >= 2, `${level.code} ${n.id}`);
        assert.deepEqual(steps.filter((s) => s.n != null).map((s) => s.n), steps.filter((s) => s.state === "on").map((_, i) => i + 1));
        for (const s of steps) if (s.kind === "toggle") assert.ok(s.patch && Object.keys(s.patch).length, `${level.code} ${n.id} ${s.id}`);
        if (variant === "solution") assert.ok(!steps.some((s) => s.state === "missing"), `${level.code} ${n.id} has a missing step in the reference`);
      }
    }
  }
});

test("pipeline + tinker strips render as compact inspector blocks", () => {
  const g = levelByCode("B01").starterGraph;
  const html = pipelineHtml(g.nodes.find((n) => n.id === "api"), g);
  assert.match(html, /Execution pipeline/);
  assert.match(html, /class="pipe-step is-off" data-pipe-step="idempotency" aria-pressed="false"[^>]*>.*Enable Idempotency Check/s);
  assert.match(html, /<span class="pipe-n">1<\/span>Persist SQLite/);
  assert.equal((html.match(/pipe-arrow/g) || []).length, 2);
  assert.equal(pipelineHtml(g.nodes.find((n) => n.id === "db"), g), "");

  assert.deepEqual(Object.fromEntries(Object.entries(TINKER_ACTIONS).map(([t, list]) => [t, list.map((a) => a.action)])), PROBE_ACTIONS, "the Tinker strip offers exactly the server's probes");
  assert.match(tinkerStripHtml({ type: "cache" }), /data-probe="flush_cache"[^>]*>Flush cache</);
  assert.match(tinkerStripHtml({ type: "queue" }), />Reclaim leases</);
  assert.match(tinkerStripHtml({ type: "authz" }), />Revoke Alice</);
  assert.match(tinkerStripHtml({ type: "database" }), />Reseed DB</);
  assert.equal(tinkerStripHtml({ type: "service" }), "");
});

// ---------------------------------------------------------------- B3 micro-probes

test("POST /api/workspace/probe runs real single-component probes, scoped to the workspace", async () => {
  await withServer(async ({ call }) => {
    // --- cache: flush_cache (B07 reference: warm a key, flush, the next read misses again)
    const b07 = levelByCode("B07");
    await call("/api/workspace/load", { levelId: b07.id, variant: "solution" }, "tabA");
    const sample = b07.sampleRequests[0];
    const send = (ws) => call("/api/workspace/request", { method: sample.method, path: sample.path, headers: sample.headers || {}, body: sample.body || {}, query: sample.query || {} }, ws);
    await send("tabA");
    const warm = (await send("tabA")).data.state;
    const cacheIds = b07.solutionGraph.nodes.filter((n) => n.type === "cache").map((n) => n.id);
    const warmIds = cacheIds.filter((id) => warm.nodes[id].cache.keys.length > 0);
    assert.ok(warmIds.length > 0, "a read populated at least one cache");
    for (const id of warmIds) {
      const res = await call("/api/workspace/probe", { nodeId: id, action: "flush_cache" }, "tabA");
      assert.equal(res.status, 200);
      assert.equal(res.data.ok, true);
      assert.match(res.data.badge.text, /^FLUSHED \d+$/);
      assert.equal(res.data.state.nodes[id].cache.keys.length, 0, "every KV key is gone");
    }

    // --- workspace scoping: tabB never loaded B07, so the same node id does not exist there.
    const other = await call("/api/workspace/probe", { nodeId: warmIds[0], action: "flush_cache" }, "tabB");
    assert.equal(other.status, 400);
    assert.equal(other.data.ok, false);

    // --- wrong probe for the node type / unknown node
    const wrong = await call("/api/workspace/probe", { nodeId: warmIds[0], action: "reclaim_leases" }, "tabA");
    assert.equal(wrong.status, 400);
    assert.match(wrong.data.error, /does not apply to a cache node/);
    assert.equal((await call("/api/workspace/probe", { nodeId: "ghost", action: "reseed" }, "tabA")).status, 400);

    // --- database: clear_rows keeps the schema, reseed re-applies seedSql
    const dbNode = b07.solutionGraph.nodes.find((n) => n.type === "database");
    const before = warm.nodes[dbNode.id].sqlite.tables;
    assert.ok(before.some((t) => t.rowCount > 0), "the origin database is seeded");
    const cleared = await call("/api/workspace/probe", { nodeId: dbNode.id, action: "clear_rows" }, "tabA");
    assert.equal(cleared.data.ok, true);
    const afterClear = cleared.data.state.nodes[dbNode.id].sqlite.tables;
    assert.deepEqual(afterClear.map((t) => t.name), before.map((t) => t.name), "schema kept");
    assert.ok(afterClear.every((t) => t.rowCount === 0));
    const reseeded = await call("/api/workspace/probe", { nodeId: dbNode.id, action: "reseed" }, "tabA");
    assert.equal(reseeded.data.ok, true);
    assert.deepEqual(reseeded.data.state.nodes[dbNode.id].sqlite.tables.map((t) => [t.name, t.rowCount]), before.map((t) => [t.name, t.rowCount]));

    // --- authz: revoke_alice really deletes the tuple and bumps the revision
    const b10 = levelByCode("B10");
    const loaded = await call("/api/workspace/load", { levelId: b10.id, variant: "solution" }, "tabA");
    const rev0 = loaded.data.state.authzRevision;
    const tuple = "SELECT COUNT(*) AS n FROM authz_tuples WHERE subject='user:alice' AND object='team:eng'";
    assert.equal((await call("/api/workspace/query", { nodeId: "az", sql: tuple }, "tabA")).data.rows[0].n, 1);
    const revoked = await call("/api/workspace/probe", { nodeId: "az", action: "revoke_alice" }, "tabA");
    assert.equal(revoked.data.ok, true);
    assert.equal(revoked.data.state.authzRevision, rev0 + 1);
    assert.equal((await call("/api/workspace/query", { nodeId: "az", sql: tuple }, "tabA")).data.rows[0].n, 0);
    assert.match(revoked.data.state.nodes.az.sqlite.recentSql.at(-1).sql, /DELETE FROM authz_tuples WHERE subject='user:alice' AND object='team:eng'/);
    // reseed brings alice back
    assert.equal((await call("/api/workspace/probe", { nodeId: "az", action: "reseed" }, "tabA")).data.ok, true);
    assert.equal((await call("/api/workspace/query", { nodeId: "az", sql: tuple }, "tabA")).data.rows[0].n, 1);
  });
});

test("queue probe: reclaim_leases expires every outstanding lease", () => {
  const b01 = levelByCode("B01");
  const rt = new WorkspaceRuntime(b01.solutionGraph, b01.id);
  try {
    const q = rt.queueNodes.get("q");
    q.enqueue({ id: "job_1", tenantId: "t1", payload: {} });
    q.enqueue({ id: "job_2", tenantId: "t2", payload: {} });
    assert.ok(q.dequeue("w1"));
    assert.ok(q.dequeue("w2"));
    assert.equal(q.snapshot().counts.LEASED, 2);
    const res = rt.probe("q", "reclaim_leases");
    assert.deepEqual([res.ok, res.badge.text], [true, "RECLAIMED 2"]);
    assert.equal(q.snapshot().counts.LEASED, 0);
    assert.equal(q.snapshot().counts.READY, 2);
    assert.equal(rt.probe("q", "reclaim_leases").badge.text, "RECLAIMED 0");
    assert.equal(rt.probe("q", "flush_cache").ok, false);
    assert.equal(rt.probe("api", "reseed").ok, false, "stateless nodes have no probes");
  } finally {
    rt.closeAllSqlite();
  }
});

// ---------------------------------------------------------------- B4 Backpack

test("Backpack: six stamps, unlocked in Sandbox, earned with 3★ in Basis Vector levels", () => {
  assert.deepEqual(STAMPS.map((s) => `${s.code} · ${s.title}`), [
    "B01 · Fair Queue + 2 Workers",
    "B02 · Atomic Rate Limiter",
    "B05 · CAS Blob Offload",
    "B06 · Resumable Stream",
    "B07 · Singleflight + L1 Shield",
    "B12 · Quorum Replicated DB",
  ]);
  const sandbox = ALL_LEVELS.find((l) => !l.code.startsWith("B"));
  const b01 = levelByCode("B01");
  for (const s of STAMPS) {
    assert.equal(levelByCode(s.code).id, s.levelId, `${s.code} points at its own vector`);
    assert.equal(stampUnlocked(s, sandbox, {}), true, "everything is unlocked in the Sandbox");
    assert.equal(stampUnlocked(s, b01, {}), false);
    assert.equal(stampUnlocked(s, b01, { [s.levelId]: { stars: 2 } }), false);
    assert.equal(stampUnlocked(s, b01, { [s.levelId]: { stars: 3 } }), true);
    // Every wire of a stamp respects the layering rules.
    const typeOf = new Map(s.nodes.map((n) => [n.key, n.type]));
    for (const e of s.edges) assert.ok(describeConnection(typeOf.get(e.from), typeOf.get(e.to)).valid, `${s.code} ${e.from}>${e.to}`);
    // …and mirrors the config of the reference node it is named after.
    const ref = levelByCode(s.code).solutionGraph;
    for (const p of s.nodes) {
      const src = ref.nodes.find((n) => n.id === p.ref);
      assert.ok(src && src.type === p.type, `${s.code} ${p.key} -> ${p.ref}`);
      for (const [k, v] of Object.entries(p.config)) if (k !== "schemaSql") assert.deepEqual(v, src.config[k], `${s.code} ${p.key}.${k}`);
    }
  }
  assert.equal(stampLockHint(STAMPS[1]), "Master B02 (3★) to unlock — or try in Sandbox");
  const quorum = resolveStamp(STAMPS[5], ALL_LEVELS);
  assert.equal(quorum.nodes[0].config.schemaSql, levelByCode("B12").solutionGraph.nodes.find((n) => n.id === "p1").config.schemaSql);
});

test("Backpack stamping drops a pre-wired block with unique ids onto a clear area, and it runs", () => {
  const sandbox = ALL_LEVELS.find((l) => !l.code.startsWith("B"));
  const graph = structuredClone(sandbox.starterGraph);
  const overlaps = (a, b) => a.x < b.x + NODE_W && a.x + NODE_W > b.x && a.y < b.y + NODE_H && a.y + NODE_H > b.y;

  for (const stamp of [...STAMPS, STAMPS[0]]) {
    // the last iteration stamps B01 a second time
    const before = structuredClone(graph);
    const fresh = instantiateStamp(resolveStamp(stamp, ALL_LEVELS), graph);
    assert.equal(fresh.nodes.length, stamp.nodes.length);
    assert.equal(fresh.edges.length, stamp.edges.length);
    for (const n of fresh.nodes) {
      assert.ok(!graph.nodes.some((o) => o.id === n.id), "node ids are unique");
      assert.ok(!graph.nodes.some((o) => overlaps(o, n)), `${stamp.code} ${n.label} lands on a clear area`);
      assert.equal(n.x % 12, 0);
      assert.equal(n.y % 12, 0);
    }
    assert.ok(!fresh.nodes.some((a) => fresh.nodes.some((b) => a !== b && overlaps(a, b))), "stamp parts do not overlap each other");
    const ids = new Set(fresh.nodes.map((n) => n.id));
    for (const e of fresh.edges) assert.ok(ids.has(e.from) && ids.has(e.to) && !graph.edges.some((o) => o.id === e.id), "wires stay inside the stamp");
    assert.deepEqual(graph, before, "instantiateStamp is pure");
    graph.nodes.push(...fresh.nodes);
    graph.edges.push(...fresh.edges);
  }
  assert.equal(new Set(graph.nodes.map((n) => n.id)).size, graph.nodes.length);
  assert.deepEqual(stampOrigin([]), { x: 48, y: 96 });

  // Undo = restoring the previous snapshot: the canvas commits a stamp as ONE graph change.
  const canvasSrc = fs.readFileSync(new URL("../public/canvas.js", import.meta.url), "utf8");
  const stampFn = canvasSrc.slice(canvasSrc.indexOf("  stampPattern(pattern) {"), canvasSrc.indexOf("  /** The hint to show while wiring"));
  assert.equal((stampFn.match(/this\.changed\(/g) || []).length, 1);

  // The composed sandbox still serves live traffic, and the stamped SQLite / cache / queue nodes are real runtimes.
  const rt = new WorkspaceRuntime(graph, sandbox.id);
  try {
    const req = sandbox.sampleRequests[0];
    const trace = rt.sendRequest({ method: req.method, path: req.path, headers: req.headers || {}, body: req.body || {}, query: req.query || {} });
    assert.ok(trace.status < 400, `sandbox request after stamping: HTTP ${trace.status}`);
    const state = rt.getLiveState();
    const stamped = graph.nodes.filter((n) => !sandbox.starterGraph.nodes.some((o) => o.id === n.id));
    for (const n of stamped) {
      if (n.type === "database") assert.deepEqual(state.nodes[n.id].sqlite.tables.map((t) => t.name), ["kv_data"]);
      if (n.type === "cache") assert.ok(state.nodes[n.id].cache);
      if (n.type === "queue") assert.equal(state.nodes[n.id].queue.counts.READY, 0);
    }
  } finally {
    rt.closeAllSqlite();
  }
});

test("Backpack is wired into the studio: rail button, popover, Sandbox composition hint", () => {
  const html = fs.readFileSync(new URL("../public/studio.html", import.meta.url), "utf8");
  assert.match(html, /id="btn-backpack"[^>]*aria-controls="backpack-pop"/);
  assert.match(html, /<div class="rail-list" id="node-palette"><\/div>\s*<span class="rail-sep"/);
  const app = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /canvas\.stampPattern\(resolveStamp\(stamp, appState\.levels\)\)/);
  assert.match(app, /api\("\/api\/workspace\/probe", "POST", \{ nodeId, action \}/);
});

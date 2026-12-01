import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ALL_LEVELS } from "../server/levels/index.js";
import { evaluateLevelChallenges } from "../server/engine/evaluator.js";
import { createAppServer, forwardableHeaders, canonicalHeaderName, MAX_WORKSPACES } from "../server/index.js";
import { NODE_TYPE_MAP, NODE_W, NODE_H, touchesRuntime, inkColor, INK_COLORS, DEFAULT_INK, labelWidth } from "../public/canvas.js";
import { captionProblems } from "../public/layout.js";
import { loopProgress } from "../public/runner.js";
import { blankGraph, formatClock, parseSchemaTables, levelContract, levelNodeDefaults, levelSchemaFor, levelPrimaryRole, hasLevelSchema, DRILL_SECONDS } from "../public/closedbook.js";

const levelByCode = (code) => ALL_LEVELS.find((l) => l.code === code);

/** Drop a component exactly the way the studio's rail does: catalog defaults + level-aware overlay. */
function dropNode(level, graph, type) {
  const meta = NODE_TYPE_MAP.get(type);
  const aware = levelNodeDefaults(level, type, graph);
  const node = {
    id: `${type}_${graph.nodes.length + 1}`,
    type,
    label: meta.defaultTitle,
    x: graph.nodes.length * 240,
    y: 120,
    config: { ...structuredClone(meta.defaultConfig || {}), ...structuredClone(aware?.config || {}) },
  };
  graph.nodes.push(node);
  return node;
}
const wire = (graph, a, b) => graph.edges.push({ id: `e${graph.edges.length + 1}`, from: a.id, to: b.id, label: "" });

async function withServer(fn) {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "POST", body, ws, headers = {} } = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(ws ? { "X-Workspace-Id": ws } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  try {
    await fn({ base, call });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------------------------------------------------------------- Closed-Book Mode

test("Closed-Book: a minimal B01 graph built from a blank board with level-aware defaults passes Challenge 1", () => {
  const level = levelByCode("B01");
  const g = blankGraph();
  assert.deepEqual(g, { nodes: [], edges: [] });

  const client = dropNode(level, g, "client");
  const api = dropNode(level, g, "service");
  const db = dropNode(level, g, "database");
  const queue = dropNode(level, g, "queue");
  const worker = dropNode(level, g, "worker");
  wire(g, client, api);
  wire(g, api, db);
  wire(g, api, queue);
  wire(g, queue, worker);

  // The dropped SQLite node carries the level's schema, not the generic `items` table.
  assert.deepEqual(parseSchemaTables(db.config.schemaSql).map((t) => t.name), ["jobs", "dlq_jobs"]);
  assert.equal(api.config.role, "job_api");
  assert.equal(worker.config.role, "job_worker");

  const report = evaluateLevelChallenges(level.id, g);
  assert.equal(report.results[0].id, "happy");
  assert.equal(report.results[0].passed, true, report.results[0].summary);

  // Without the level-aware overlay the same wiring cannot serve POST /v1/jobs.
  const generic = structuredClone(g);
  for (const n of generic.nodes) n.config = structuredClone(NODE_TYPE_MAP.get(n.type).defaultConfig || {});
  assert.equal(evaluateLevelChallenges(level.id, generic).results[0].passed, false);
});

test("Closed-Book: rebuilding every Basis Vector's starter topology from the rail passes its happy path", () => {
  for (const level of ALL_LEVELS.filter((l) => l.code.startsWith("B"))) {
    const g = blankGraph();
    const map = new Map();
    for (const n of level.starterGraph.nodes) map.set(n.id, dropNode(level, g, n.type));
    for (const e of level.starterGraph.edges) wire(g, map.get(e.from), map.get(e.to));
    const first = evaluateLevelChallenges(level.id, g).results[0];
    assert.equal(first.passed, true, `${level.code}: ${first.summary}`);
  }
});

test("Closed-Book: schema helpers, worker roles and the API & schema contract are derived from the level", () => {
  const b01 = levelByCode("B01");
  const contract = levelContract(b01);
  assert.deepEqual(contract.endpoints.map((e) => `${e.method} ${e.path}`), ["POST /v1/jobs"]);
  assert.ok(contract.endpoints[0].fields.includes("tenant_id") && contract.endpoints[0].fields.includes("idempotency_key"));
  const jobs = contract.stores[0].tables.find((t) => t.name === "jobs");
  assert.deepEqual(jobs.columns.map((c) => c.name), ["id", "tenant_id", "type", "payload", "status", "attempts", "lease_owner", "idempotency_key"]);
  assert.equal(jobs.columns[0].pk, true);
  assert.equal(jobs.columns[5].type, "INTEGER");
  // The contract comes from the NAIVE schema: the reference's UNIQUE constraint is not leaked.
  assert.ok(!JSON.stringify(contract).includes("UNIQUE"));

  // Every level exposes at least one endpoint and one table, without duplicates.
  for (const level of ALL_LEVELS) {
    const c = levelContract(level);
    assert.ok(c.endpoints.length >= 1, `${level.code} endpoints`);
    assert.equal(new Set(c.endpoints.map((e) => `${e.method} ${e.path}`)).size, c.endpoints.length);
    assert.ok(c.stores.flatMap((s) => s.tables).length >= 1, `${level.code} tables`);
    for (const t of c.stores.flatMap((s) => s.tables)) assert.ok(t.columns.length >= 2, `${level.code}.${t.name} columns`);
  }

  // Worker role follows the level; the Nth shard dropped mirrors the Nth starter shard.
  const b03 = levelByCode("B03");
  const b06 = levelByCode("B06");
  assert.equal(levelPrimaryRole(b03, "worker"), "search_shard");
  assert.equal(levelPrimaryRole(b06, "worker"), "log_runner");
  const g = blankGraph();
  const s1 = dropNode(b03, g, "worker");
  const s2 = dropNode(b03, g, "worker");
  assert.equal(s1.config.role, "search_shard");
  assert.notEqual(s1.config.shardId, s2.config.shardId);
  assert.ok(Array.isArray(s1.config.seedDocs) && s1.config.seedDocs.length > 0);
  assert.equal(dropNode(b06, blankGraph(), "worker").config.role, "log_runner");

  // Schema + seed for the DB inspector's "Load level schema & seed" button.
  const b08 = levelByCode("B08");
  const schema = levelSchemaFor(b08, "database");
  assert.match(schema.schemaSql, /CREATE TABLE inventory/);
  assert.match(schema.seedSql, /seat_A12/);
  const generic = { type: "database", config: structuredClone(NODE_TYPE_MAP.get("database").defaultConfig) };
  assert.equal(hasLevelSchema(generic, schema), false);
  assert.equal(hasLevelSchema({ config: { schemaSql: `  ${schema.schemaSql.replace(/\n/g, "\n  ")}` } }, schema), true);
  const authz = levelNodeDefaults(levelByCode("B10"), "authz", blankGraph());
  assert.match(authz.config.schemaSql, /authz_tuples/);
  assert.match(authz.config.seedSql, /team:eng/);

  // The sandbox has no level to be aware of; types a level does not use keep catalog defaults.
  const sandbox = ALL_LEVELS.find((l) => !l.code.startsWith("B"));
  assert.equal(levelNodeDefaults(sandbox, "database", blankGraph()), null);
  assert.equal(levelSchemaFor(sandbox, "database"), null);
  assert.equal(levelNodeDefaults(b01, "authz", blankGraph()), null);

  assert.equal(DRILL_SECONDS, 900);
  assert.equal(formatClock(900), "15:00");
  assert.equal(formatClock(61), "01:01");
  assert.equal(formatClock(-4), "00:00");
  assert.deepEqual(
    parseSchemaTables(`CREATE TABLE IF NOT EXISTS t (a TEXT, b INTEGER DEFAULT (1 + 2), PRIMARY KEY (a, b)); -- c\nCREATE TABLE u (x REAL NOT NULL, UNIQUE (x));`).map((t) => [t.name, t.columns.map((c) => `${c.name}:${c.type}:${c.pk}`)]),
    [
      ["t", ["a:TEXT:true", "b:INTEGER:true"]],
      ["u", ["x:REAL:false"]],
    ]
  );
});

// ---------------------------------------------------------------- per-tab workspaces + HTTP fidelity

test("workspaces are isolated per X-Workspace-Id; bare /sandbox curls go to the most recently active one", async () => {
  await withServer(async ({ base, call }) => {
    const state = async (ws) => (await (await call("/api/workspace/state", { method: "GET", ws })).json()).state;

    assert.equal((await call("/api/workspace/load", { ws: "tab-a", body: { levelId: "sandbox", variant: "starter" } })).status, 200);
    const loadB = await (await call("/api/workspace/load", { ws: "tab-b", body: { levelId: "07-job-scheduler", variant: "starter" } })).json();
    assert.equal(loadB.workspaceId, "tab-b");

    // Two tabs, two levels, two runtimes: neither clobbers the other.
    assert.equal((await state("tab-a")).levelId, "sandbox");
    assert.equal((await state("tab-b")).levelId, "07-job-scheduler");
    assert.ok((await state("tab-a")).nodes.db.sqlite.tables.some((t) => t.name === "notes"));
    assert.ok((await state("tab-b")).nodes.db.sqlite.tables.some((t) => t.name === "jobs"));

    // A fault in one tab is invisible in the other.
    await call("/api/workspace/fault", { ws: "tab-b", body: { nodeId: "w1", patch: { crashed: true } } });
    assert.equal((await state("tab-b")).nodes.w1.fault.crashed, true);
    assert.ok(Object.values((await state("tab-a")).nodes).every((n) => !n.fault.crashed));

    // A pinned curl lands in its own workspace, whichever tab was active last.
    const pinned = await call("/sandbox/v1/notes", { ws: "tab-a", body: { author: "tab_a", title: "pinned", body: "x" } });
    assert.equal(pinned.status, 201);
    assert.ok((await state("tab-a")).nodes.db.sqlite.tables.find((t) => t.name === "notes").rows.some((r) => r.author === "tab_a"));

    // SSE is scoped by ?workspaceId=: tab-b never sees tab-a's terminal traffic.
    const ac = new AbortController();
    const streamB = await fetch(`${base}/api/workspace/events?workspaceId=tab-b`, { signal: ac.signal });
    const reader = streamB.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let pending = null; // one outstanding read at a time, so a timed-out wait never swallows a chunk
    const readFor = async (ms) => {
      const stop = new Promise((resolve) => setTimeout(() => resolve(null), ms));
      for (;;) {
        pending ||= reader.read().catch(() => ({ done: true }));
        const chunk = await Promise.race([pending, stop]);
        if (!chunk) return buf;
        pending = null;
        if (chunk.done) return buf;
        buf += decoder.decode(chunk.value, { stream: true });
        if (buf.includes("event: traffic")) return buf;
      }
    };
    assert.match(await readFor(300), /event: ready\ndata: \{"workspaceId":"tab-b"/);
    await call("/sandbox/v1/notes", { ws: "tab-a", body: { author: "tab_a", title: "not for b", body: "x" } });
    assert.ok(!(await readFor(250)).includes("event: traffic"), "tab-b must not receive tab-a traffic");

    // A bare curl follows the most recently active tab: first tab-b (jobs), then tab-a (notes).
    await state("tab-b");
    const bareB = await call("/sandbox/v1/jobs", { body: { tenant_id: "t1", type: "resize" } });
    assert.ok(bareB.status < 300, `bare curl should reach tab-b's job API, got ${bareB.status}`);
    assert.match(await readFor(1500), /event: traffic\ndata: \{"source":"sandbox","workspaceId":"tab-b"/);
    ac.abort();

    await state("tab-a");
    const bareA = await call("/sandbox/v1/notes", { body: { author: "bare", title: "latest tab", body: "x" } });
    assert.equal(bareA.status, 201);
    assert.ok((await state("tab-a")).nodes.db.sqlite.tables.find((t) => t.name === "notes").rows.some((r) => r.author === "bare"));
    assert.equal((await state("tab-b")).nodes.db.sqlite.tables.find((t) => t.name === "jobs").rowCount, 1);

    // Idle workspaces beyond the cap are pruned (oldest first); the newest always survives.
    await call("/api/workspace/load", { ws: "old-1", body: { levelId: "sandbox", variant: "starter" } });
    for (let i = 0; i < MAX_WORKSPACES + 2; i++) await call("/api/workspace/load", { ws: `bulk-${i}`, body: { levelId: "08-rate-limiter", variant: "starter" } });
    assert.equal((await state(`bulk-${MAX_WORKSPACES + 1}`)).levelId, "08-rate-limiter");
    assert.equal((await state("old-1")).levelId, "07-job-scheduler", "a pruned workspace restarts from the default runtime");
  });
});

test("malformed JSON bodies are rejected with HTTP 400 instead of being wrapped as { raw }", async () => {
  await withServer(async ({ call }) => {
    for (const path of ["/api/workspace/load", "/api/workspace/sync", "/api/workspace/request", "/api/workspace/evaluate", "/sandbox/v1/notes"]) {
      const res = await call(path, { body: '{"levelId": "sandbox",' });
      assert.equal(res.status, 400, path);
      assert.deepEqual(await res.json(), { ok: false, error: "Invalid JSON body" });
    }
    // An empty body is still fine, and the server keeps serving afterwards.
    assert.equal((await call("/api/workspace/load", { body: { levelId: "sandbox" } })).status, 200);
    assert.equal((await call("/sandbox/v1/notes", { method: "GET" })).status, 200);
    assert.equal((await call("/api/workspace/nope", { body: {} })).status, 404);
  });
});

test("/sandbox forwards every end-to-end header to the runtime and drops hop-by-hop ones", async () => {
  assert.equal(canonicalHeaderName("last-event-id"), "Last-Event-ID");
  assert.equal(canonicalHeaderName("x-api-key"), "X-API-Key");
  assert.deepEqual(
    forwardableHeaders({
      host: "127.0.0.1:4242",
      connection: "keep-alive",
      "content-type": "application/json",
      "content-length": "12",
      "transfer-encoding": "chunked",
      "user-agent": "curl/8",
      accept: "*/*",
      "sec-fetch-mode": "cors",
      "x-workspace-id": "tab-a",
      "idempotency-key": "idem_1",
      "x-fencing-token": "7",
      "x-tenant-id": "team_alpha",
      authorization: "Bearer t0k",
      "last-event-id": "42",
    }),
    { "Idempotency-Key": "idem_1", "X-Fencing-Token": "7", "X-Tenant-ID": "team_alpha", Authorization: "Bearer t0k", "Last-Event-ID": "42" }
  );

  await withServer(async ({ call }) => {
    await call("/api/workspace/load", { ws: "hdr", body: { levelId: "sandbox", variant: "starter" } });
    const res = await call("/sandbox/v1/notes", {
      ws: "hdr",
      body: { author: "hdr", title: "t", body: "b" },
      headers: { "Idempotency-Key": "idem_curl_1", "X-Tenant-Id": "team_alpha", "X-Request-Source": "terminal", Authorization: "Bearer t0k", "Last-Event-ID": "9" },
    });
    assert.equal(res.status, 201);
    const { state } = await (await call("/api/workspace/state", { method: "GET", ws: "hdr" })).json();
    const sent = state.recentTraces[state.recentTraces.length - 1].request.headers;
    assert.equal(sent["Idempotency-Key"], "idem_curl_1", "the caller's key wins over the client's auto-generated one");
    assert.equal(sent["X-Tenant-ID"], "team_alpha");
    assert.equal(sent["X-Request-Source"], "terminal");
    assert.equal(sent.Authorization, "Bearer t0k");
    assert.equal(sent["Last-Event-ID"], "9");
    for (const k of Object.keys(sent)) assert.ok(!/^(host|connection|content-length|content-type|x-workspace-id)$/i.test(k), `${k} must not be forwarded`);
  });

  // A forwarded Idempotency-Key really dedups in a level that honours it.
  await withServer(async ({ call }) => {
    const level = levelByCode("B01");
    await call("/api/workspace/load", { ws: "idem", body: { levelId: level.id, variant: "solution" } });
    const post = () => call("/sandbox/v1/jobs", { ws: "idem", body: { tenant_id: "t1", type: "resize" }, headers: { "Idempotency-Key": "same-key" } });
    await post();
    await post();
    const { state } = await (await call("/api/workspace/state", { method: "GET", ws: "idem" })).json();
    assert.equal(state.nodes.db.sqlite.tables.find((t) => t.name === "jobs").rowCount, 1);
  });
});

// ---------------------------------------------------------------- whiteboard + mission + layout

test("annotation-only edits are whiteboard-only; ink defaults to amber, never error-red", () => {
  assert.equal(touchesRuntime([{ kind: "frame", id: "f" }, { kind: "text", id: "t" }, { kind: "stroke", id: "s" }]), false);
  assert.equal(touchesRuntime([{ kind: "frame", id: "f" }, { kind: "node", id: "n" }]), true);
  assert.equal(touchesRuntime([{ kind: "edge", id: "e" }]), true);
  assert.equal(touchesRuntime([]), false);

  assert.equal(DEFAULT_INK, "amber");
  assert.deepEqual(Object.keys(INK_COLORS), ["amber", "blue", "green", "red"]);
  assert.equal(inkColor(undefined), INK_COLORS.amber);
  assert.equal(inkColor("blue"), INK_COLORS.blue);

  // The canvas maps annotation-only moves / nudges / duplicates to the "annotate" reason, and the
  // app only syncs / marks "Fix" for non-board reasons.
  const canvasSrc = fs.readFileSync(new URL("../public/canvas.js", import.meta.url), "utf8");
  assert.match(canvasSrc, /touchesRuntime\(d\.origins\) \? "annotate"/);
  assert.match(canvasSrc, /touchesRuntime\(list\) \? "nudge" : "annotate-nudge"/);
  const appSrc = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(appSrc, /const boardOnly = String\(reason\)\.startsWith\("annotate"\);/);
  assert.match(appSrc, /isFix: !moveOnly && !boardOnly, sync: !boardOnly/);
  assert.match(canvasSrc, /touchesRuntime\(clones\) \? "duplicate" : "annotate"/);
  const exportSrc = fs.readFileSync(new URL("../public/export.js", import.meta.url), "utf8");
  assert.match(exportSrc.slice(exportSrc.indexOf("const STYLE_PROPS")), /"filter"/);
});

test("Send → Break → Fix → Run chips are a monotonic progression", () => {
  assert.equal(loopProgress({}), 0);
  assert.equal(loopProgress({ send: true }), 1);
  assert.equal(loopProgress({ send: true, fix: true }), 3, "reaching Fix implies Break");
  assert.equal(loopProgress({ run: true }), 4, "Run alone completes the loop — no mixed ticks");
  assert.equal(loopProgress({ break: true, run: false }), 2);
});

test("B01 opens at ~100% zoom: captions fit on the unspread layout and the board fits a 1440px stage", () => {
  const b01 = levelByCode("B01");
  const authored = (g) => g.nodes.map((n) => [n.id, n.x, n.y]);
  for (const g of [b01.starterGraph, b01.solutionGraph]) {
    assert.equal(captionProblems(g).score, 0);
    // fitToView at 1440×900: stage = 1440 − drawer clamp(372, 30vw, 468); chrome insets 86 / 12.
    const stageW = 1440 - Math.min(468, Math.max(372, 1440 * 0.3));
    const availW = stageW - 86 - 12;
    const xs = g.nodes.map((n) => n.x);
    const width = Math.max(...xs) + NODE_W - Math.min(...xs);
    const zoom = Math.min(1.12, availW / (width + 16));
    assert.ok(zoom >= 0.97 && zoom <= 1.12, `fit zoom ${zoom.toFixed(3)} for ${authored(g).length} nodes`);
    assert.ok(Math.max(...g.nodes.map((n) => n.y)) + NODE_H < 500);
  }
  assert.ok(labelWidth("Submit job") >= 10 * 6.3, "caption boxes are sized for the 10.5px label font");
});

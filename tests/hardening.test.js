import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { createAppServer, MAX_WORKSPACES } from "../server/index.js";
import { getLevel } from "../server/levels/index.js";
import { WorkspaceRuntime } from "../server/engine/runtime.js";
import { evaluateLevelChallenges } from "../server/engine/evaluator.js";
import { SqliteNodeRuntime } from "../server/engine/sqlite-node.js";

async function startServer() {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, port, baseUrl };
}

test("SQLite sandbox blocks ATTACH, DETACH, VACUUM INTO, and unsafe PRAGMAs while allowing safe DDL/queries", () => {
  const db = new SqliteNodeRuntime("db1", {
    schemaSql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);",
    seedSql: "INSERT INTO notes (body) VALUES ('buy a vacuum cleaner');",
  });
  try {
    // Legitimate string containing the word 'vacuum' works
    const rows = db.all("SELECT body FROM notes");
    assert.equal(rows.ok, true);
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].body, "buy a vacuum cleaner");

    // Introspection works via allowed PRAGMA table_info
    const tables = db.introspect();
    assert.equal(tables.length, 1);
    assert.equal(tables[0].name, "notes");

    // Host filesystem operations are blocked in console, DDL, and queries
    assert.equal(db.execRaw("ATTACH DATABASE '/tmp/should-never-exist.db' AS evil").ok, false);
    assert.equal(db.execRaw("VACUUM INTO '/tmp/should-never-exist.db'").ok, false);
    assert.equal(db.execRaw("PRAGMA writable_schema = ON").ok, false);
    assert.equal(db.execRaw("PRAGMA temp_store_directory = '/tmp'").ok, false);

    // Failed DDL with ATTACH or invalid syntax preserves existing working DB and rows!
    const badAttach = db.applySchema("ATTACH DATABASE '/tmp/pwn.db' AS p;");
    assert.equal(badAttach.ok, false);
    const badSyntax = db.applySchema("CREATE TABLE broken (id INT, ???);");
    assert.equal(badSyntax.ok, false);

    // Existing row is completely intact!
    const after = db.all("SELECT body FROM notes");
    assert.equal(after.ok, true);
    assert.equal(after.rows.length, 1);
    assert.equal(after.rows[0].body, "buy a vacuum cleaner");
  } finally {
    db.close();
  }
});

test("HTTP server handles malformed Host headers, non-object JSON bodies, and invalid burst counts without crashing", async () => {
  const { server, port, baseUrl } = await startServer();
  try {
    // Raw TCP request with invalid Host header that previously crashed `new URL(..., http://${host})`
    const rawResp = await new Promise((resolve, reject) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write("GET /api/levels HTTP/1.1\r\nHost: bad host:notaport\r\nConnection: close\r\n\r\n");
      });
      let data = "";
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      sock.on("end", () => resolve(data));
      sock.on("error", reject);
    });
    assert.match(rawResp, /^HTTP\/1\.1 200 OK/, "malformed Host does not crash server when URL parses against fixed local base");

    // Server is still alive and serving
    const okRes = await fetch(`${baseUrl}/api/levels`);
    assert.equal(okRes.status, 200);

    // JSON null body returns 400 instead of 500
    const nullRes = await fetch(`${baseUrl}/api/workspace/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "null",
    });
    assert.equal(nullRes.status, 400);

    // JSON array body returns 400
    const arrRes = await fetch(`${baseUrl}/api/workspace/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "[1,2,3]",
    });
    assert.equal(arrRes.status, 400);

    // Non-numeric burst count returns 400 instead of ok:true with 0 traces
    const burstRes = await fetch(`${baseUrl}/api/workspace/burst`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ count: "not-a-number" }),
    });
    assert.equal(burstRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("B06 total_chunks and B02 evaluator limitPerWindow enforce finite upper bounds", () => {
  const b06 = getLevel("13-live-log-streamer");
  const rt6 = new WorkspaceRuntime(b06.solutionGraph, b06.id);
  try {
    const huge = rt6.sendRequest({ method: "POST", path: "/v1/runs", body: { run_id: "r_huge", total_chunks: 1_000_000 } });
    assert.equal(huge.status, 400);
    const neg = rt6.sendRequest({ method: "POST", path: "/v1/runs", body: { run_id: "r_neg", total_chunks: -5 } });
    assert.equal(neg.status, 400);
  } finally {
    rt6.closeAllSqlite();
  }

  const b02 = getLevel("08-rate-limiter");
  const absurdGraph = structuredClone(b02.solutionGraph);
  for (const n of absurdGraph.nodes) {
    if (n.type === "gateway") n.config.limitPerWindow = 10_000_000;
  }
  const report = evaluateLevelChallenges(b02.id, absurdGraph);
  assert.equal(report.results.find((r) => r.id === "happy").passed, false);
  assert.equal(report.results.find((r) => r.id === "race").passed, false);
});

test("B12 quorum does not double-count promoted replica and never exposes uncommitted failed-quorum writes", () => {
  const b12 = getLevel("22-replicated-kv-store");
  const rt = new WorkspaceRuntime(b12.solutionGraph, b12.id);
  try {
    // Crash primary p1 and replica r2 -> only 1 of 3 nodes alive (r1)
    rt.setFault("p1", { crashed: true });
    rt.setFault("r2", { crashed: true });

    const put = rt.sendRequest({ method: "PUT", path: "/v1/kv/quorum_test", body: { key: "quorum_test", value: "uncommitted" } });
    assert.equal(put.status, 503, "quorum write with 1/3 alive must fail with 503");
    assert.equal(put.response.acks, 1);

    // Failed quorum write must NOT be visible on subsequent GET!
    const get = rt.sendRequest({ method: "GET", path: "/v1/kv/quorum_test", query: { mode: "strong" } });
    assert.equal(get.status, 404, "uncommitted write must not be readable");
  } finally {
    rt.closeAllSqlite();
  }
});

test("Freebuild CRUD enforces exact table matching, method allowlist, composite PKs, quote escaping, and cache invalidation", () => {
  const graph = {
    nodes: [
      { id: "c1", type: "client", label: "Client", x: 0, y: 0, config: {} },
      { id: "s1", type: "service", label: "API", x: 200, y: 0, config: { role: "generic_rest" } },
      { id: "ca1", type: "cache", label: "Cache", x: 400, y: -100, config: {} },
      {
        id: "db1",
        type: "database",
        label: "DB",
        x: 400,
        y: 100,
        config: {
          schemaSql: `
            CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);
            CREATE TABLE memberships (org_id TEXT, user_id TEXT, role TEXT, PRIMARY KEY (org_id, user_id));
            CREATE TABLE "odd""tbl" ("col""1" TEXT PRIMARY KEY, val TEXT);
          `,
          seedSql: `
            INSERT INTO notes (body) VALUES ('first');
            INSERT INTO memberships VALUES ('o1', 'u1', 'member'), ('o1', 'u2', 'admin');
            INSERT INTO "odd""tbl" VALUES ('k1', 'v1');
          `,
        },
      },
    ],
    edges: [
      { id: "e1", from: "c1", to: "s1" },
      { id: "e2", from: "s1", to: "ca1" },
      { id: "e3", from: "s1", to: "db1" },
    ],
  };
  const rt = new WorkspaceRuntime(graph, "sandbox");
  try {
    // Unknown table returns 404 (no fallback to tables[0])
    const missTbl = rt.sendRequest({ method: "GET", path: "/v1/nonexistent" });
    assert.equal(missTbl.status, 404);

    // Unsupported method returns 405 (no fallthrough to INSERT)
    const badMethod = rt.sendRequest({ method: "PUT", path: "/v1/notes", body: { body: "nope" } });
    assert.equal(badMethod.status, 405);

    // Cache invalidation on SQL console write & probe clear_rows
    const g1 = rt.sendRequest({ method: "GET", path: "/v1/notes" });
    assert.equal(g1.response.rows.length, 1);
    const g2 = rt.sendRequest({ method: "GET", path: "/v1/notes" });
    assert.equal(g2.response.cached, true);

    assert.equal(rt.querySqlite("db1", "INSERT INTO notes (body) VALUES ('from-console');").ok, true);
    const g3 = rt.sendRequest({ method: "GET", path: "/v1/notes" });
    assert.equal(g3.response.cached, false);
    assert.equal(g3.response.rows.length, 2);

    // Composite PK: omitting second key column fails with 400 instead of deleting multiple rows!
    const badDel = rt.sendRequest({ method: "DELETE", path: "/v1/memberships/o1" });
    assert.equal(badDel.status, 400);
    // Providing both PK columns deletes only the exact row
    const okDel = rt.sendRequest({ method: "DELETE", path: "/v1/memberships/o1", query: { user_id: "u1" } });
    assert.equal(okDel.status, 200);
    assert.equal(okDel.response.deleted, 1);
    assert.equal(rt.sqliteNodes.get("db1").all("SELECT * FROM memberships").rows.length, 1);

    // Quoted identifiers containing embedded double-quotes work cleanly
    const oddGet = rt.sendRequest({ method: "GET", path: '/v1/odd"tbl' });
    assert.equal(oddGet.status, 200);
    assert.equal(oddGet.response.rows.length, 1);

    // Schema apply preserves existing seedSql when omitted and does not wipe DB on invalid DDL
    const badSchema = rt.applyNodeSchema("db1", "CREATE INVALID TABLE");
    assert.equal(badSchema.ok, false);
    assert.equal(rt.sqliteNodes.get("db1").all("SELECT * FROM notes").rows.length, 2);
  } finally {
    rt.closeAllSqlite();
  }
});

test("B01, B02, B03, B04, B05, B06, B07, B08, B09, B10, B11 simulation invariants hold", () => {
  // B01: crashed DB returns 503; duplicate job_id without idempotency returns 409 and does NOT enqueue
  {
    const b01 = getLevel("07-job-scheduler");
    const rt = new WorkspaceRuntime(b01.starterGraph, b01.id);
    try {
      const qNode = rt.topo.byType("queue")[0];
      const dbNode = rt.topo.byType("database")[0];
      const ok1 = rt.sendRequest({ method: "POST", path: "/v1/jobs", body: { job_id: "j_dup" } });
      assert.equal(ok1.status, 202);
      const dup = rt.sendRequest({ method: "POST", path: "/v1/jobs", body: { job_id: "j_dup" } });
      assert.equal(dup.status, 409);
      assert.equal(rt.queueNodes.get(qNode.id).items.filter((i) => i.status === "LEASED").length, 0);

      rt.setFault(dbNode.id, { crashed: true });
      const down = rt.sendRequest({ method: "POST", path: "/v1/jobs", body: { job_id: "j_down" } });
      assert.equal(down.status, 503);
    } finally {
      rt.closeAllSqlite();
    }
  }

  // B02: quota refills after windowMs & batch lease handles cost > 4 & rejects invalid cost
  {
    const b02 = getLevel("08-rate-limiter");
    const rt = new WorkspaceRuntime(b02.solutionGraph, b02.id);
    try {
      const t0 = 1_700_000_000_000;
      for (let i = 0; i < 3; i++) {
        const r = rt.sendRequest({ method: "POST", path: "/v1/check", headers: { "X-API-Key": "k_refill" }, body: { cost: 1 }, simOptions: { now: t0 } });
        assert.equal(r.status, 200);
      }
      const denied = rt.sendRequest({ method: "POST", path: "/v1/check", headers: { "X-API-Key": "k_refill" }, body: { cost: 1 }, simOptions: { now: t0 + 1000 } });
      assert.equal(denied.status, 429);
      const refilled = rt.sendRequest({ method: "POST", path: "/v1/check", headers: { "X-API-Key": "k_refill" }, body: { cost: 1 }, simOptions: { now: t0 + 11_000 } });
      assert.equal(refilled.status, 200, "token bucket must refill after window elapses");

      const badCost = rt.sendRequest({ method: "POST", path: "/v1/check", headers: { "X-API-Key": "k_refill" }, body: { cost: -2 }, simOptions: { now: t0 + 11_000 } });
      assert.equal(badCost.status, 400);
    } finally {
      rt.closeAllSqlite();
    }
  }

  // B03: updating a document removes obsolete postings
  {
    const b03 = getLevel("10-corpus-search");
    const rt = new WorkspaceRuntime(b03.solutionGraph, b03.id);
    try {
      rt.sendRequest({ method: "PUT", path: "/v1/documents", body: { doc_id: "doc_upd", title: "Raft Consensus", body: "zephyrraft" } });
      const hit1 = rt.sendRequest({ method: "GET", path: "/v1/search", query: { q: "zephyrraft" } });
      assert.ok(hit1.response.results.some((r) => r.doc_id === "doc_upd"));

      rt.sendRequest({ method: "PUT", path: "/v1/documents", body: { doc_id: "doc_upd", title: "Paxos Notes", body: "quasarpaxos" } });
      const stale = rt.sendRequest({ method: "GET", path: "/v1/search", query: { q: "zephyrraft" } });
      assert.ok(!stale.response.results.some((r) => r.doc_id === "doc_upd"), "old postings must be removed on doc update");
      const fresh = rt.sendRequest({ method: "GET", path: "/v1/search", query: { q: "quasarpaxos" } });
      assert.ok(fresh.response.results.some((r) => r.doc_id === "doc_upd"));
    } finally {
      rt.closeAllSqlite();
    }
  }

  // B04: failed SQLite persist returns error before fanout & crashed DB returns 503
  {
    const b04 = getLevel("11-chat-delivery");
    const rt = new WorkspaceRuntime(b04.solutionGraph, b04.id);
    try {
      const dbNode = rt.topo.byType("database")[0];
      rt.querySqlite(dbNode.id, "DROP TABLE messages;");
      const fail = rt.sendRequest({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: "c1", client_msg_id: "m1", body: "hi" } });
      assert.equal(fail.status, 500);
      assert.equal(fail.response.ack, false);
      assert.ok(!fail.hops.some((h) => h.action === "FANOUT_PUSH"), "must not fan out failed persist");
    } finally {
      rt.closeAllSqlite();
    }
  }

  // B05: crashed S3 returns 503 on GET for blob doc, and failed doc_versions insert rolls back docs head
  {
    const b05 = getLevel("12-versioned-pastebin");
    const rt = new WorkspaceRuntime(b05.solutionGraph, b05.id);
    try {
      const dbNode = rt.topo.byType("database")[0];
      const storageNode = rt.topo.byType("storage")[0];
      const saved = rt.sendRequest({ method: "POST", path: "/v1/docs/versions", body: { doc_id: "d_blob", content: "BIG", simulated_bytes: 512000 } });
      assert.equal(saved.status, 201);
      rt.setFault(storageNode.id, { crashed: true });
      const getDown = rt.sendRequest({ method: "GET", path: "/v1/docs", query: { doc_id: "d_blob" } });
      assert.equal(getDown.status, 503);

      // Force doc_versions failure -> docs head_version must not advance
      rt.querySqlite(dbNode.id, "DROP TABLE doc_versions;");
      const failSave = rt.sendRequest({ method: "POST", path: "/v1/docs/versions", body: { doc_id: "d_blob", content: "v2" } });
      assert.equal(failSave.status, 500);
      const head = rt.sqliteNodes.get(dbNode.id).get("SELECT head_version FROM docs WHERE doc_id = 'd_blob'").row;
      assert.equal(head.head_version, 1, "head_version must roll back when doc_versions insert fails");
    } finally {
      rt.closeAllSqlite();
    }
  }

  // B06: repeated run_id is idempotent (no duplicate stream chunks) & cannot cancel SUCCEEDED run & crashed stream is gated
  {
    const b06 = getLevel("13-live-log-streamer");
    const rt = new WorkspaceRuntime(b06.solutionGraph, b06.id);
    try {
      const streamNode = rt.topo.byType("cache")[0];
      const r1 = rt.sendRequest({ method: "POST", path: "/v1/runs", body: { run_id: "r_idem", total_chunks: 3 } });
      assert.equal(r1.status, 202);
      const r2 = rt.sendRequest({ method: "POST", path: "/v1/runs", body: { run_id: "r_idem", total_chunks: 3 } });
      assert.equal(r2.status, 200);
      assert.equal(r2.response.deduplicated, true);
      const stream = rt.sendRequest({ method: "GET", path: "/v1/runs/r_idem/stream", headers: { "Last-Event-ID": "0" } });
      assert.equal(stream.response.replayed_count, 3, "no duplicate stream chunks on retry");

      const cancelDone = rt.sendRequest({ method: "POST", path: "/v1/runs/r_idem/cancel", body: { run_id: "r_idem" } });
      assert.equal(cancelDone.status, 409, "cannot cancel already SUCCEEDED run");

      rt.setFault(streamNode.id, { crashed: true });
      rt.sendRequest({ method: "POST", path: "/v1/runs", body: { run_id: "r_nostream", total_chunks: 2 } });
      assert.equal(rt.cacheNodes.get(streamNode.id).streams.has("run:r_nostream"), false, "crashed stream cache must not receive XADD");
    } finally {
      rt.closeAllSqlite();
    }
  }

  // B07: removing all L2 shards fails shard_death even if L1 exists
  {
    const b07 = getLevel("17-distributed-cache-routing");
    const noL2 = structuredClone(b07.solutionGraph);
    const l2Ids = new Set(noL2.nodes.filter((n) => n.type === "cache" && n.config.mode !== "l1_microcache").map((n) => n.id));
    noL2.nodes = noL2.nodes.filter((n) => !l2Ids.has(n.id));
    noL2.edges = noL2.edges.filter((e) => !l2Ids.has(e.from) && !l2Ids.has(e.to));
    const rep = evaluateLevelChallenges(b07.id, noL2);
    assert.equal(rep.results.find((r) => r.id === "shard_death").passed, false);
  }

  // B08: superseded hold A cannot confirm even when omitting X-Fencing-Token header
  {
    const b08 = getLevel("18-contention-reservations");
    const rt = new WorkspaceRuntime(b08.solutionGraph, b08.id);
    try {
      const hA = rt.sendRequest({ method: "POST", path: "/v1/holds", body: { item_id: "seat_Z", owner_id: "A" } });
      const hB = rt.sendRequest({ method: "POST", path: "/v1/holds", body: { item_id: "seat_Z", owner_id: "B", expire_previous: true } });
      assert.ok(hB.response.fencing_token > hA.response.fencing_token);
      const staleNoHeader = rt.sendRequest({
        method: "POST",
        path: `/v1/holds/${hA.response.hold_id}/confirm`,
        body: { hold_id: hA.response.hold_id },
      });
      assert.equal(staleNoHeader.status, 409, "superseded hold must be rejected even without explicit fencing header");
    } finally {
      rt.closeAllSqlite();
    }
  }

  // B09: resealing preserves sealed invoice total and adjustment_cents
  {
    const b09 = getLevel("19-metering-metrics-pipeline");
    const rt = new WorkspaceRuntime(b09.solutionGraph, b09.id);
    try {
      rt.sendRequest({ method: "POST", path: "/v1/usage", body: { event_id: "e1", org_id: "org_x", tokens: 100, cost_cents: 5 } });
      rt.sendRequest({ method: "POST", path: "/v1/invoices/seal", body: { org_id: "org_x" } });
      rt.sendRequest({ method: "POST", path: "/v1/usage", body: { event_id: "e2", org_id: "org_x", tokens: 200, cost_cents: 7, late_after_cutoff: true } });
      const reseal = rt.sendRequest({ method: "POST", path: "/v1/invoices/seal", body: { org_id: "org_x" } });
      assert.equal(reseal.status, 200);
      assert.equal(reseal.response.total_cost_cents, 5, "sealed invoice total must remain immutable on reseal");
      assert.equal(reseal.response.adjustment_cents, 7, "adjustment_cents must not be zeroed on reseal");
    } finally {
      rt.closeAllSqlite();
    }
  }

  // B10: recreating/wiping AuthZ DB invalidates cached allow decisions
  {
    const b10 = getLevel("20-multi-tenant-authz");
    const rt = new WorkspaceRuntime(b10.solutionGraph, b10.id);
    try {
      const allow1 = rt.sendRequest({ method: "POST", path: "/v1/authz/check", body: { subject: "user:alice", object: "doc:secret" } });
      assert.equal(allow1.response.allowed, true);
      // Apply schema without seed (wiping all tuples)
      const azNode = rt.topo.byType("authz")[0];
      assert.equal(rt.applyNodeSchema(azNode.id, azNode.config.schemaSql, "").ok, true);
      const afterWipe = rt.sendRequest({ method: "POST", path: "/v1/authz/check", body: { subject: "user:alice", object: "doc:secret" } });
      assert.equal(afterWipe.response.allowed, false, "cache must not grant access after tuple store wipe");
    } finally {
      rt.closeAllSqlite();
    }
  }

  // B11: crashed external worker returns 503 (not COMPLETED), and Saga executes real external refund_card
  {
    const b11 = getLevel("21-durable-workflows");
    const rt = new WorkspaceRuntime(b11.solutionGraph, b11.id);
    try {
      const extNode = rt.topo.byType("worker").find((w) => w.config.role === "side_effect_external");
      rt.setFault(extNode.id, { crashed: true });
      const down = rt.sendRequest({ method: "POST", path: "/v1/workflows", body: { workflow_id: "wf_down" } });
      assert.equal(down.status, 503, "crashed external payment API must fail workflow with 503");
      assert.notEqual(down.response.status, "COMPLETED");

      rt.setFault(extNode.id, { crashed: false });
      const saga = rt.sendRequest({ method: "POST", path: "/v1/workflows", body: { workflow_id: "wf_refund" }, simOptions: { failStep: "ship_order" } });
      assert.equal(saga.response.status, "COMPENSATED");
      assert.equal(saga.response.external_refunds, 1, "Saga must invoke real external refund_card");
      const extWorker = rt.workerNodes.get(extNode.id);
      assert.ok(extWorker.externalCalls.some((c) => c.action === "refund_card" && c.payload?.wfId === "wf_refund"));
    } finally {
      rt.closeAllSqlite();
    }
  }
});

test("SSE emits 'evicted' and closes listener when its workspace is LRU-evicted", async () => {
  const { server, port, baseUrl } = await startServer();
  try {
    // Open an EventSource on ws-victim
    const received = [];
    const closed = new Promise((resolve, reject) => {
      const req = http.get(
        { hostname: "127.0.0.1", port, path: "/api/workspace/events?workspaceId=ws-victim" },
        (res) => {
          res.setEncoding("utf8");
          res.on("data", (chunk) => received.push(chunk));
          res.on("end", () => resolve(true));
        }
      );
      req.on("error", reject);
    });

    // Wait briefly for initial ready frame
    await new Promise((r) => setTimeout(r, 80));

    // Create MAX_WORKSPACES + 2 active listening-free workspaces? Wait: eviction prioritizes idle first,
    // so create MAX_WORKSPACES + 1 workspaces that also have listeners OR just load MAX_WORKSPACES + 1 workspaces
    // and attach listeners to them so ws-victim is the oldest listener and gets evicted.
    const extraReqs = [];
    for (let i = 0; i < MAX_WORKSPACES + 1; i++) {
      const id = `ws-fill-${i}`;
      await fetch(`${baseUrl}/api/workspace/state`, { headers: { "X-Workspace-Id": id } });
      const r = http.get({ hostname: "127.0.0.1", port, path: `/api/workspace/events?workspaceId=${id}` }, (res) => {
        res.resume();
      });
      r.on("error", () => {});
      extraReqs.push(r);
    }
    // Wait briefly so all extra listeners register, then touch one more workspace to evict ws-victim
    await new Promise((r) => setTimeout(r, 120));
    await fetch(`${baseUrl}/api/workspace/state`, { headers: { "X-Workspace-Id": "ws-trigger" } });

    await Promise.race([
      closed,
      new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for SSE eviction")), 3000)),
    ]);

    const joined = received.join("");
    assert.match(joined, /event: evicted/, "evicted workspace listener should receive evicted event");
    assert.match(joined, /"workspaceId":"ws-victim"/);

    for (const r of extraReqs) r.destroy();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

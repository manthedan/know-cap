import test from "node:test";
import assert from "node:assert/strict";
import { ALL_LEVELS } from "../server/levels/index.js";
import { evaluateLevelChallenges } from "../server/engine/evaluator.js";
import { createAppServer } from "../server/index.js";
import { WorkspaceRuntime } from "../server/engine/runtime.js";
import { exportToExcalidraw, exportFileBase } from "../public/export.js";
import { routeGraphEdges, placeLabel, labelGap, LABEL_ATTACH_GAP, NODE_W, NODE_H, microBadgeForHop } from "../public/canvas.js";
import { captionProblems } from "../public/layout.js";
import { sqlLogStatus, prioritizeColumns } from "../public/inspector.js";
import { diffAgainstReference, nudgesForChallenge, CHALLENGE_NUDGES, graphSignature } from "../public/learn.js";
import { splitPathQuery, foldQueryIntoPath, buildCurl } from "../public/util.js";

const level = (id) => ALL_LEVELS.find((l) => l.id === id);
const basis = ALL_LEVELS.filter((l) => l.code.startsWith("P"));

// ---------------------------------------------------------------- .excalidraw export

test("exportToExcalidraw produces a valid Excalidraw v2 scene with bound arrows, frames, text and freedraw", () => {
  const graph = level("07-job-scheduler").solutionGraph;
  const annotations = {
    frames: [{ id: "f1", x: 200, y: 120, w: 420, h: 300, label: "VPC us-east-1", style: "dashed" }],
    texts: [{ id: "t1", x: 40, y: 20, text: "10k jobs/s x 2 KB\n= 20 MB/s" }],
    strokes: [{ id: "s1", points: [[700, 150], [760, 140], [800, 200], [740, 240], [700, 150]] }],
  };
  const scene = exportToExcalidraw(graph, annotations);

  // File envelope
  assert.equal(scene.type, "excalidraw");
  assert.equal(scene.version, 2);
  assert.equal(typeof scene.source, "string");
  assert.ok(Array.isArray(scene.elements));
  assert.equal(typeof scene.appState, "object");
  assert.deepEqual(scene.files, {});
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(scene)), "scene must round-trip through JSON");

  // Every element carries the base fields Excalidraw's restore() expects
  const ids = new Set();
  for (const el of scene.elements) {
    for (const k of ["id", "type", "x", "y", "width", "height", "angle", "strokeColor", "backgroundColor", "seed", "version", "versionNonce", "groupIds", "boundElements"]) {
      assert.ok(k in el, `${el.type} ${el.id} is missing ${k}`);
    }
    for (const k of ["x", "y", "width", "height"]) assert.ok(Number.isFinite(el[k]), `${el.id}.${k} must be finite`);
    assert.equal(el.isDeleted, false);
    assert.ok(!ids.has(el.id), `duplicate element id ${el.id}`);
    ids.add(el.id);
  }
  const byId = new Map(scene.elements.map((e) => [e.id, e]));
  const ofType = (t) => scene.elements.filter((e) => e.type === t);

  // nodes -> rectangle + bound text
  const rects = ofType("rectangle");
  assert.equal(rects.length, graph.nodes.length);
  for (const r of rects) {
    assert.equal(r.width, NODE_W);
    assert.equal(r.height, NODE_H);
    const bound = r.boundElements.find((b) => b.type === "text");
    assert.ok(bound, "rectangle must bind its label");
    const label = byId.get(bound.id);
    assert.equal(label.type, "text");
    assert.equal(label.containerId, r.id);
    assert.ok(label.text.length > 0);
  }

  // edges -> arrow with startBinding / endBinding + bound label
  const arrows = ofType("arrow");
  assert.equal(arrows.length, graph.edges.length);
  for (const a of arrows) {
    assert.ok(a.points.length >= 2);
    assert.deepEqual(a.points[0], [0, 0], "arrow points are relative to its origin");
    assert.equal(a.endArrowhead, "arrow");
    for (const binding of [a.startBinding, a.endBinding]) {
      const target = byId.get(binding.elementId);
      assert.equal(target?.type, "rectangle", "arrow must bind to a rectangle that exists");
      assert.ok(target.boundElements.some((b) => b.type === "arrow" && b.id === a.id), "binding must be mutual");
    }
    const lbl = a.boundElements.find((b) => b.type === "text");
    assert.ok(lbl, "labelled wire must bind its caption");
    assert.equal(byId.get(lbl.id).containerId, a.id);
  }
  const e3 = byId.get("edge-e3");
  assert.equal(e3.startBinding.elementId, "node-api");
  assert.equal(e3.endBinding.elementId, "node-q");
  assert.equal(byId.get("edge-e3-label").text, "Fair enqueue");

  // frames -> frame (children reference it and are ordered below it)
  const frames = ofType("frame");
  assert.equal(frames.length, 1);
  assert.equal(frames[0].name, "VPC us-east-1");
  const kids = scene.elements.filter((e) => e.frameId === frames[0].id);
  assert.ok(kids.some((k) => k.type === "rectangle"), "nodes inside the zone become frame children");
  const frameIdx = scene.elements.indexOf(frames[0]);
  for (const k of kids) assert.ok(scene.elements.indexOf(k) < frameIdx, "frame children must precede their frame");

  // text notes -> text, ink -> freedraw
  const note = byId.get("text-t1");
  assert.equal(note.type, "text");
  assert.equal(note.containerId, null);
  assert.equal(note.text, "10k jobs/s x 2 KB\n= 20 MB/s");
  const ink = ofType("freedraw");
  assert.equal(ink.length, 1);
  assert.equal(ink[0].points.length, 5);
  assert.deepEqual(ink[0].points[0], [0, 0]);
  assert.equal(ink[0].x, 700);

  // Pure + deterministic, and tolerant of a board with no annotations at all
  assert.deepEqual(exportToExcalidraw(graph, annotations), scene);
  const bare = exportToExcalidraw(graph, undefined);
  assert.equal(bare.elements.filter((e) => e.type === "frame").length, 0);
  assert.equal(exportFileBase({ code: "P01", title: "Job Scheduler & Queue" }), "p01-job-scheduler-queue");
});

// ---------------------------------------------------------------- routing + captions

test("fan-out wires leave on separate lanes and every caption stays attached to its own wire", () => {
  for (const lvl of ALL_LEVELS) {
    for (const graph of [lvl.starterGraph, lvl.solutionGraph].filter(Boolean)) {
      const routes = routeGraphEdges(graph.nodes, graph.edges);
      assert.equal(routes.size, graph.edges.length, `${lvl.id}: every wire is routed`);

      // Wires sharing a source never start from the same point
      const starts = new Map();
      for (const e of graph.edges) {
        const p = routes.get(e.id)[0];
        const key = `${e.from}|${p.x.toFixed(1)}|${p.y.toFixed(1)}`;
        assert.ok(!starts.has(key), `${lvl.id}: ${e.id} and ${starts.get(key)} bunch on the same exit point`);
        starts.set(key, e.id);
      }

      const nodeRects = graph.nodes.map((n) => ({ x1: n.x, y1: n.y, x2: n.x + NODE_W, y2: n.y + NODE_H + 4 }));
      const placed = [];
      for (const e of graph.edges) {
        const pts = routes.get(e.id);
        const pos = placeLabel(pts, e.label, nodeRects, placed);
        placed.push(pos.rect);
        const d = labelGap(pts, pos.rect);
        assert.ok(d <= LABEL_ATTACH_GAP, `${lvl.id}: caption "${e.label}" floats ${d.toFixed(1)}px from wire ${e.id}`);
        assert.ok(!nodeRects.some((n) => pos.rect.x1 < n.x2 && pos.rect.x2 > n.x1 && pos.rect.y1 < n.y2 && pos.rect.y2 > n.y1) || pos.text !== e.label, `${lvl.id}: caption "${e.label}" covers a card`);
      }
    }
  }

  // Shipped layouts give every caption room: shown in full, on its wire, covering no card or other caption
  for (const lvl of ALL_LEVELS) {
    for (const graph of [lvl.starterGraph, lvl.solutionGraph].filter(Boolean)) {
      assert.deepEqual(captionProblems(graph), { truncated: 0, overlapping: 0, score: 0 }, `${lvl.id}: a wire caption is shortened or collides`);
    }
  }
  const e3pos = (() => {
    const g = level("07-job-scheduler").solutionGraph;
    const routes = routeGraphEdges(g.nodes, g.edges);
    const rects = g.nodes.map((n) => ({ x1: n.x, y1: n.y, x2: n.x + NODE_W, y2: n.y + NODE_H + 4 }));
    const placed = [];
    let found = null;
    for (const e of g.edges) {
      const pos = placeLabel(routes.get(e.id), e.label, rects, placed);
      placed.push(pos.rect);
      if (e.id === "e3") found = { pos, pts: routes.get(e.id) };
    }
    return found;
  })();
  assert.equal(e3pos.pos.text, "Fair enqueue");
  assert.ok(labelGap(e3pos.pts, e3pos.pos.rect) <= LABEL_ATTACH_GAP, "`Fair enqueue` stays on the Job API -> Queue wire");

  // P01 reference: Job API -> SQLite exits above Job API -> Queue on the same (right) side
  const g = level("07-job-scheduler").solutionGraph;
  const r = routeGraphEdges(g.nodes, g.edges);
  const api = g.nodes.find((n) => n.id === "api");
  const toDb = r.get("e2")[0];
  const toQ = r.get("e3")[0];
  assert.equal(toDb.x, api.x + NODE_W);
  assert.equal(toQ.x, api.x + NODE_W);
  assert.ok(toDb.y < toQ.y, "upper branch exits above the lower branch");
});

// ---------------------------------------------------------------- SQL log labels

test("Recent SQL log labels READ as rows returned and WRITE/EXEC as rows changed", () => {
  assert.deepEqual(sqlLogStatus({ kind: "READ", changes: 1, status: "ok" }), { text: "1 row returned", tone: "info" });
  assert.deepEqual(sqlLogStatus({ kind: "READ", changes: 3, status: "ok" }), { text: "3 rows returned", tone: "info" });
  assert.deepEqual(sqlLogStatus({ kind: "READ", changes: 0, status: "ok" }), { text: "0 rows returned", tone: "info" });
  assert.deepEqual(sqlLogStatus({ kind: "WRITE", changes: 1, status: "ok" }), { text: "1 row changed", tone: "ok" });
  assert.deepEqual(sqlLogStatus({ kind: "WRITE", changes: 2, status: "ok" }), { text: "2 rows changed", tone: "ok" });
  assert.deepEqual(sqlLogStatus({ kind: "EXEC", changes: 4, status: "ok" }), { text: "4 rows changed", tone: "ok" });
  assert.equal(sqlLogStatus({ kind: "DDL", changes: 0, status: "ok" }), null);
  assert.equal(sqlLogStatus({ kind: "WRITE", changes: 0, status: "ERROR: UNIQUE constraint failed" }).tone, "bad");
  for (const n of [0, 1, 5]) assert.ok(!/changed/.test(sqlLogStatus({ kind: "READ", changes: n, status: "ok" }).text), "a READ never claims a change");

  const cols = prioritizeColumns([{ name: "payload" }, { name: "tenant_id" }, { name: "status" }, { name: "id" }, { name: "attempts" }]);
  assert.deepEqual(cols.map((c) => c.name), ["id", "status", "attempts", "payload", "tenant_id"]);
});

// ---------------------------------------------------------------- deterministic nudges

test("every challenge the baseline fails is bound to its own reference differences", () => {
  for (const lvl of basis) {
    const report = evaluateLevelChallenges(lvl.id, lvl.starterGraph);
    const diffs = diffAgainstReference(lvl.starterGraph, lvl.solutionGraph);
    for (const res of report.results.filter((r) => !r.passed)) {
      const key = `${lvl.id}:${res.id}`;
      assert.ok(CHALLENGE_NUDGES[key], `${key} has no deterministic nudge binding`);
      const out = nudgesForChallenge(diffs, res, lvl.id);
      assert.equal(out.exact, true, `${key} should resolve to an exact nudge`);
      assert.ok(out.nudges.length >= 1);
      for (const d of out.nudges) assert.ok(CHALLENGE_NUDGES[key].includes(d.ref), `${key} offered unrelated nudge ${d.ref}`);
    }
    // Once the learner matches the reference there is nothing left to nudge
    assert.equal(diffAgainstReference(lvl.solutionGraph, lvl.solutionGraph).length, 0);
  }
  const b01 = level("07-job-scheduler");
  const diffs = diffAgainstReference(b01.starterGraph, b01.solutionGraph);
  assert.deepEqual(nudgesForChallenge(diffs, { id: "poison_dlq" }, b01.id).nudges.map((d) => d.ref), ["cfg:q.dlqEnabled"]);
  assert.deepEqual(nudgesForChallenge(diffs, { id: "noisy_tenant" }, b01.id).nudges.map((d) => d.ref), ["cfg:q.mode"]);
});

test("graphSignature ignores layout/labels but changes on config or wiring edits (stale-evaluation guard)", () => {
  const g = JSON.parse(JSON.stringify(level("07-job-scheduler").solutionGraph));
  const sig = graphSignature(g);
  g.nodes[0].x += 240;
  g.nodes[0].label = "Renamed";
  assert.equal(graphSignature(g), sig);
  g.nodes.find((n) => n.id === "q").config.dlqEnabled = false;
  assert.notEqual(graphSignature(g), sig);
  g.nodes.find((n) => n.id === "q").config.dlqEnabled = true;
  assert.equal(graphSignature(g), sig);
  g.edges.pop();
  assert.notEqual(graphSignature(g), sig);
});

// ---------------------------------------------------------------- replay badges + request path

test("replayed hops are labelled as replays, never as live +1 row mutations", () => {
  const insert = { action: "PERSIST_JOB", sql: "INSERT INTO jobs VALUES (?)", status: "ok" };
  assert.equal(microBadgeForHop(insert).text, "+1 row");
  assert.equal(microBadgeForHop(insert, { replay: true }).text, "Replay: INSERT");
  assert.equal(microBadgeForHop({ action: "ENQUEUE", status: "ok" }, { replay: true }).text, "Replay: ENQUEUE");
  assert.equal(microBadgeForHop({ action: "WORKER_CRASH_MID_JOB", status: "error" }, { replay: true }).text, "CRASH");
});

test("query params live in the editable path: folded from presets, parsed on send and in cURL", () => {
  const path = foldQueryIntoPath("/v1/search", { q: "raft consensus", k: 5 });
  assert.equal(path, "/v1/search?q=raft%20consensus&k=5");
  assert.deepEqual(splitPathQuery(path), { path: "/v1/search", query: { q: "raft consensus", k: "5" } });
  assert.deepEqual(splitPathQuery("/v1/jobs"), { path: "/v1/jobs", query: {} });
  const curl = buildCurl({ method: "GET", path: "/v1/search?q=raft&k=5", headersText: "{}", bodyText: "{}" }, "http://127.0.0.1:4242");
  assert.ok(curl.includes("'http://127.0.0.1:4242/sandbox/v1/search?q=raft&k=5'"));
  // Editing the path removes the param: nothing hidden survives
  const edited = buildCurl({ method: "GET", path: "/v1/search?q=paxos", headersText: "{}", bodyText: "{}", query: { k: 5 } }, "http://x");
  assert.ok(edited.includes("/sandbox/v1/search?q=paxos'") && !edited.includes("k=5"));
  assert.ok(buildCurl({ method: "DELETE", path: "/v1/notes/1", headersText: "{}", bodyText: "{}" }, "http://x").startsWith("curl -X DELETE"));
});

test("sandbox REST honours the PATCH and DELETE methods offered in the request editor", () => {
  const rt = new WorkspaceRuntime(level("sandbox").starterGraph, "sandbox");
  try {
    const created = rt.sendRequest({ method: "POST", path: "/v1/notes", body: { author: "ada", title: "draft", body: "v1" } });
    assert.equal(created.status, 201);
    const id = created.response.rowid;

    const patched = rt.sendRequest({ method: "PATCH", path: `/v1/notes/${id}`, body: { title: "final" } });
    assert.equal(patched.status, 200);
    assert.equal(patched.response.updated, 1);
    assert.equal(rt.querySqlite("db", `SELECT title FROM notes WHERE id = ${id}`).rows[0].title, "final");

    const before = rt.querySqlite("db", "SELECT COUNT(*) AS n FROM notes").rows[0].n;
    const deleted = rt.sendRequest({ method: "DELETE", path: `/v1/notes/${id}` });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.response.deleted, 1);
    assert.equal(rt.querySqlite("db", "SELECT COUNT(*) AS n FROM notes").rows[0].n, before - 1, "DELETE removes a row; it never inserts one");

    assert.equal(rt.sendRequest({ method: "DELETE", path: `/v1/notes/${id}` }).status, 404);
    assert.equal(rt.sendRequest({ method: "DELETE", path: "/v1/notes" }).status, 400);
  } finally {
    rt.closeAllSqlite();
  }
});

// ---------------------------------------------------------------- live /sandbox -> SSE sync

/** Minimal SSE reader over fetch: resolves the next event with the given name. */
function sseReader(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  return async function next(name, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = { event: "message", data: "" };
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) ev.event = line.slice(6).trim();
          else if (line.startsWith("data:")) ev.data += line.slice(5).trim();
        }
        if (ev.event === name) return JSON.parse(ev.data);
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for SSE event "${name}"`);
      const { value, done } = await reader.read();
      if (done) throw new Error("SSE stream ended early");
      buf += decoder.decode(value, { stream: true });
    }
  };
}

test("GET /api/workspace/events streams { trace, state } for every /sandbox request, and SQL log kinds are truthful", async () => {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const ac = new AbortController();

  try {
    await post("/api/workspace/load", { levelId: "sandbox", variant: "starter" });

    const stream = await fetch(`${base}/api/workspace/events`, { signal: ac.signal });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("content-type"), /text\/event-stream/);
    const next = sseReader(stream);
    const ready = await next("ready");
    assert.equal(ready.levelId, "sandbox");

    // A terminal `curl -X POST .../sandbox/v1/notes` is broadcast with its trace + fresh state
    const curl = await post("/sandbox/v1/notes", { author: "terminal", title: "Live sync", body: "from curl" });
    assert.equal(curl.status, 201);
    const ev = await next("traffic");
    assert.equal(ev.source, "sandbox");
    assert.equal(ev.levelId, "sandbox");
    assert.equal(ev.trace.status, 201);
    assert.ok(ev.trace.hops.length >= 4);
    const notes = ev.state.nodes.db.sqlite.tables.find((t) => t.name === "notes");
    assert.ok(notes.rows.some((r) => r.author === "terminal"), "pushed state already contains the new SQLite row");

    // GET with a query string also streams
    const get = await fetch(`${base}/sandbox/v1/notes?limit=5`);
    assert.equal(get.status, 200);
    const ev2 = await next("traffic");
    assert.equal(ev2.trace.request.method, "GET");

    // Studio-originated requests do NOT echo on the stream; the path may carry its own query string
    const viaUi = await (await post("/api/workspace/request", { method: "GET", path: "/v1/notes?limit=1" })).json();
    assert.equal(viaUi.trace.status, 200);
    assert.equal(viaUi.trace.request.path, "/v1/notes");
    assert.deepEqual(viaUi.trace.request.query, { limit: "1" });

    // SQLite log: the INSERT is a WRITE with 1 change; the SELECT is a READ whose count is rows returned
    const log = viaUi.state.nodes.db.sqlite.recentSql;
    const write = log.find((e) => e.kind === "WRITE" && /^INSERT/i.test(e.sql));
    const read = [...log].reverse().find((e) => e.kind === "READ");
    assert.ok(write && read, "log has both a WRITE and a READ");
    assert.deepEqual(sqlLogStatus(write), { text: "1 row changed", tone: "ok" });
    assert.match(sqlLogStatus(read).text, /^\d+ rows? returned$/);
  } finally {
    ac.abort();
    await new Promise((resolve) => server.close(resolve));
  }
});

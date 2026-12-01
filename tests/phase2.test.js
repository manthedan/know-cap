// Stabilization and layout polish regressions.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ALL_LEVELS } from "../server/levels/index.js";
import { createAppServer } from "../server/index.js";
import { NODE_W, NODE_H, barCovers } from "../public/canvas.js";
import { buildCurl, createDraftStore, isSavedGraph } from "../public/util.js";
import { STAMPS } from "../public/backpack.js";
import { pipelineHtml, renderConfigFields, tinkerStripHtml, SERVICE_ROLE_LABELS } from "../public/inspector.js";

const read = (rel) => fs.readFileSync(new URL(`../public/${rel}`, import.meta.url), "utf8");
const levelByCode = (code) => ALL_LEVELS.find((l) => l.code === code);

/** Minimal Web Storage stand-in. */
const memoryStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), size: () => m.size };
};

test("drafts are isolated per tab, fall back to the last saved draft on a fresh visit, and round-trip an empty board", () => {
  const local = memoryStorage(); // shared by every tab
  const s1 = memoryStorage();
  const s2 = memoryStorage();
  const tab1 = createDraftStore({ session: s1, local, workspaceId: "ws_one" });
  const tab2 = createDraftStore({ session: s2, local, workspaceId: "ws_two" });
  const KEY = "know_cap_graph_v1:07-job-scheduler";

  assert.equal(tab1.get(KEY), null);
  assert.equal(tab1.has(KEY), false);
  tab1.set(KEY, { nodes: [{ id: "a" }], edges: [] });
  tab2.set(KEY, { nodes: [{ id: "b" }, { id: "c" }], edges: [] }); // tab 2 edits the same level later

  // Reloading tab 1 (same sessionStorage + workspace id) restores tab 1's own draft, not tab 2's.
  const tab1Reloaded = createDraftStore({ session: s1, local, workspaceId: "ws_one" });
  assert.deepEqual(tab1Reloaded.get(KEY).nodes.map((n) => n.id), ["a"]);
  assert.deepEqual(tab2.get(KEY).nodes.map((n) => n.id), ["b", "c"]);

  // A fresh visit (new workspace id, empty session) starts from the most recently saved draft.
  const fresh = createDraftStore({ session: memoryStorage(), local, workspaceId: "ws_three" });
  assert.deepEqual(fresh.get(KEY).nodes.map((n) => n.id), ["b", "c"]);
  assert.equal(fresh.has(KEY), true);
  // A duplicated tab inherits sessionStorage but gets a new workspace id: it must not read tab 1's slot.
  assert.deepEqual(createDraftStore({ session: s1, local, workspaceId: "ws_dup" }).get(KEY).nodes.map((n) => n.id), ["b", "c"]);

  // A deliberately cleared board is a valid draft, in or out of Closed-Book mode.
  tab1.set(KEY, { nodes: [], edges: [] });
  assert.equal(isSavedGraph(tab1Reloaded.get(KEY)), true);
  assert.equal(tab1Reloaded.get(KEY).nodes.length, 0);
  assert.equal(isSavedGraph(null), false);
  assert.equal(isSavedGraph({ nodes: [] }), false);
  assert.equal(isSavedGraph({ nodes: "x", edges: [] }), false);

  // Storage that throws or is missing never breaks the app.
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); } };
  const safe = createDraftStore({ session: broken, local: null, workspaceId: "ws_x" });
  safe.set(KEY, { nodes: [], edges: [] });
  assert.equal(safe.get(KEY, "fallback"), "fallback");

  const app = read("app.js");
  assert.match(app, /return isSavedGraph\(g\) \? g : null;/);
  assert.doesNotMatch(app, /blankOk/);
});

test("Copy cURL pins the request to the tab's workspace, and the server honours it", async () => {
  const draft = { method: "POST", path: "/v1/jobs", headersText: '{"X-Tenant": "acme"}', bodyText: '{"a": 1}' };
  const curl = buildCurl(draft, "http://127.0.0.1:4242", "ws_tab1");
  assert.match(curl, /^curl -X POST 'http:\/\/127\.0\.0\.1:4242\/sandbox\/v1\/jobs' \\\n {2}-H 'X-Workspace-Id: ws_tab1' \\\n {2}-H 'X-Tenant: acme'/);
  assert.doesNotMatch(buildCurl(draft, "http://x"), /X-Workspace-Id/);
  for (const src of [read("app.js"), read("runner.js")]) assert.doesNotMatch(src, /buildCurl\([^)]*location\.origin\)/, "every UI cURL carries the workspace id");

  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, ws) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(ws ? { "X-Workspace-Id": ws } : {}) }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const sandbox = ALL_LEVELS.find((l) => !l.code.startsWith("P"));
    const req = sandbox.sampleRequests.find((r) => r.method === "POST") || sandbox.sampleRequests[0];
    await post("/api/workspace/load", { levelId: sandbox.id }, "ws_tab1");
    await post("/api/workspace/load", { levelId: sandbox.id }, "ws_tab2"); // tab 2 is now the most recently active
    const rows = (state) => Object.values(state.nodes).reduce((n, x) => n + (x.sqlite?.tables || []).reduce((a, t) => a + t.rowCount, 0), 0);
    const before1 = rows((await post("/api/workspace/sync", { levelId: sandbox.id, graph: sandbox.starterGraph }, "ws_tab1")).state);
    const before2 = rows((await post("/api/workspace/sync", { levelId: sandbox.id, graph: sandbox.starterGraph }, "ws_tab2")).state);
    // The exact command the UI copies for tab 1, replayed as a fetch.
    const res = await fetch(`${base}/sandbox${req.path}`, { method: req.method, headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws_tab1", ...(req.headers || {}) }, body: JSON.stringify(req.body || {}) });
    assert.ok(res.status < 400, `sandbox HTTP ${res.status}`);
    const after1 = rows((await post("/api/workspace/sync", { levelId: sandbox.id, graph: sandbox.starterGraph }, "ws_tab1")).state);
    const after2 = rows((await post("/api/workspace/sync", { levelId: sandbox.id, graph: sandbox.starterGraph }, "ws_tab2")).state);
    assert.ok(after1 > before1, "the pinned curl wrote into tab 1's workspace");
    assert.equal(after2, before2, "…and left the more recently active tab 2 untouched");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("node bar flips below when the slot above holds a neighbour or a wire caption", () => {
  const box = { x1: 100, x2: 500, y1: 54, y2: 90 };
  assert.equal(barCovers(box, [], []), false);
  assert.equal(barCovers(box, [{ x: 300, y: 80 - NODE_H }], []), true, "a component above");
  assert.equal(barCovers(box, [{ x: 500 + 1, y: 40 }, { x: 100 - NODE_W - 1, y: 40 }], []), false, "side neighbours are clear");
  assert.equal(barCovers(box, [], [{ x1: 260, x2: 340, y1: 60, y2: 78 }]), true, "an `INSERT job` caption above");
  assert.equal(barCovers(box, [], [{ x1: 260, x2: 340, y1: 120, y2: 138 }]), false);
  const src = read("canvas.js");
  assert.match(src, /barBelow = above < this\.insets\.top - 6 \|\| \(covers\(above\) && !covers\(below\)\);/);
  assert.match(src, /this\.placedLabels\s*\)/);
});

test("wiring: only valid targets get the green dashed outline", () => {
  const src = read("canvas.js");
  assert.match(src, /canDrop && describeConnection\(wireFromType, n\.type\)\.valid && "is-drop-ok"/);
  assert.match(src, /hovered && !hint\.valid && "is-drop-warn"/);
});

test("failure spotlight keeps the causal path readable and the upstream hop crisp", () => {
  const css = read("styles.css");
  assert.match(css, /\.has-fail-spot \.sd-node:not\(\.is-spot\):not\(\.is-spot-up\), \.has-fail-spot \.sd-edge-group:not\(\.is-spot\) \{ opacity: 0\.6; \}/);
  assert.match(css, /:root\[data-theme="light"\] \.has-fail-spot [^{]*\{ opacity: 0\.68; \}/);
  assert.match(read("canvas.js"), /spotUpId === n\.id && "is-spot-up"/);
});

test("pipeline arrows travel with the step that follows them", () => {
  const g = levelByCode("P01").starterGraph;
  const html = pipelineHtml(g.nodes.find((n) => n.id === "api"), g);
  const items = html.match(/<li>[\s\S]*?<\/li>/g);
  assert.equal(items.length, 3);
  assert.doesNotMatch(items[0], /pipe-arrow/, "no arrow on the first step");
  for (const li of items.slice(1)) assert.match(li, /^<li><span class="pipe-arrow" aria-hidden="true">→<\/span>/);
  assert.doesNotMatch(html, /<li class="pipe-arrow"/);
  assert.match(read("styles.css"), /\.pipe-flow li \{ display: inline-flex;/);
});

test("inspector: slim sticky chrome and human-readable service roles", () => {
  const src = read("inspector.js");
  const sticky = src.slice(src.indexOf('<div class="insp-sticky">'), src.indexOf("${isSql ? `<div data-insp-panel"));
  assert.match(sticky, /chaosStripHtml\(fault\)/);
  assert.match(sticky, /data-insp-tab="data"/);
  assert.doesNotMatch(sticky, /tinker/i, "Tinker lives in the body, next to Live tables");
  assert.match(src, /Live tables · real node:sqlite<\/span>\$\{tinkerStripHtml\(node\)\}/);
  assert.doesNotMatch(tinkerStripHtml({ type: "database" }), /chaos-strip-label/);

  const html = renderConfigFields({ type: "service", config: { role: "job_api" } });
  assert.match(html, /<option value="job_api" selected>Job Scheduler API<\/option>/);
  assert.match(html, /<option value="generic_rest" >Generic REST \(Auto-SQLite\)<\/option>/);
  assert.match(html, /<option value="kv_coordinator" >Replicated KV Coordinator<\/option>/);
  assert.equal(Object.keys(SERVICE_ROLE_LABELS).length, 13);
  // Other selects keep their raw runtime values.
  assert.match(renderConfigFields({ type: "queue", config: { mode: "fifo" } }), /<option value="fifo" selected>fifo<\/option>/);
});

test("Mission: one Reference Preview notice, single-line contract header, opt-in starting nudge, consistent hint numbers", () => {
  const runner = read("runner.js");
  assert.match(runner, /const loopHtml = evaluation\?\.referencePreview\s*\? ""/);
  assert.equal((runner.match(/Reference Preview/g) || []).length, 1, "one card");
  assert.doesNotMatch(runner, /contract-kicker/);
  assert.match(runner, /<details class="blank-hint"><summary>Need a starting nudge\?<\/summary>/);
  assert.doesNotMatch(runner, /focal \? [12] : [23]/, "Nudge is 1 and Exact fix is 2 on every card");

  const app = read("app.js");
  const run = app.slice(app.indexOf("async function runChallenges()"), app.indexOf("function launchConfetti()"));
  assert.match(run, /if \(preview\) hideToast\(\);/);
  assert.doesNotMatch(run, /Reference Preview —/);
  assert.match(app, /commitGraph\(\{ sync: false \}\);/);
  assert.match(app, /canvas\.pulseNode\(nodeId, res\.badge\.tone\);/);
  assert.match(app, /sound\.pop\(res\.badge\.tone\);/);
  assert.match(app, /isNext && !isCur \? `<span class="next-badge">/);

  const css = read("styles.css");
  assert.doesNotMatch(css, /contract-kicker/);
  assert.match(css, /\.next-badge, \.cur-badge \{ flex: none; white-space: nowrap;/);
  assert.match(css, /\.toast \{[^}]*text-wrap: balance;/);
  assert.match(read("studio.html"), /class="canvas-empty"[^>]*>Empty whiteboard · Drag your first component from the left rail</);
  assert.match(css, /\.canvas-wrap\.is-empty \.canvas-empty \{ display: block; \}/);
});

test("Backpack stamps are listed in ascending pattern order", () => {
  const codes = STAMPS.map((s) => s.code);
  assert.deepEqual(codes, ["P01", "P02", "P05", "P06", "P07", "P12"]);
  assert.deepEqual(codes, [...codes].sort());
});

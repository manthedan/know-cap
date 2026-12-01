// Frontend hardening and UI polish regressions.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ALL_LEVELS } from "../server/levels/index.js";
import {
  buildCurl,
  buildCurlCommand,
  encodeCurlPath,
  sanitizeGraph,
  sanitizeAnnotations,
  sanitizeDraft,
  finiteNum,
  GEOMETRY_LIMIT,
  classifyEvalResponse,
  evalRewards,
  createRevisionGate,
  createSerialQueue,
  tracePassed,
} from "../public/util.js";
import {
  InteractiveCanvas,
  NODE_W,
  NODE_H,
  ACTION_PILL_LIFT,
  ACTION_PILL_LIFT_CLEAR,
  actionPillLift,
  labelWidth,
  LABEL_ATTACH_GAP,
  barCovers,
  chooseBarPlacement,
  liveHitDelta,
  normalizeAnnotations,
  shouldClearFailMark,
  spaceKeyPolicy,
} from "../public/canvas.js";
import { pngExportSize, PNG_MAX_SIDE } from "../public/export.js";
import { canWriteSqlOutput } from "../public/inspector.js";

const read = (rel) => fs.readFileSync(new URL(`../public/${rel}`, import.meta.url), "utf8");
const levelByCode = (code) => ALL_LEVELS.find((l) => l.code === code);
const clone = (x) => JSON.parse(JSON.stringify(x));
/** Source of one top-level `function name(…) { … }` in app.js (up to the next top-level declaration). */
const fnSource = (src, name) => {
  const start = src.search(new RegExp(`\\n(async )?function ${name}\\(`));
  assert.ok(start >= 0, `function ${name} exists`);
  const rest = src.slice(start + 1);
  const end = rest.search(/\n}\n/);
  return rest.slice(0, end + 2);
};

// ---------------------------------------------------------------- minimal DOM stand-in for the canvas

function fakeEl(extra = {}) {
  const listeners = new Map();
  const classes = new Set();
  const kids = new Map();
  return {
    innerHTML: "",
    style: { setProperty() {} },
    dataset: {},
    attrs: {},
    listeners,
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, on) => ((on === undefined ? !classes.has(c) : on) ? classes.add(c) : classes.delete(c), classes.has(c)),
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return this.attrs[k] ?? null;
    },
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) || []), fn]),
    querySelector(sel) {
      if (!sel.startsWith("#")) return null;
      if (!kids.has(sel)) kids.set(sel, fakeEl());
      return kids.get(sel);
    },
    querySelectorAll: () => [],
    appendChild() {},
    contains: () => false,
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1400, height: 900 }),
    emit(type, ev) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    ...extra,
  };
}

/** A real InteractiveCanvas driven by fake elements; returns the handles the tests poke at. */
function makeCanvas(graph, { annotations } = {}) {
  const win = fakeEl();
  const doc = { activeElement: null, body: {}, querySelector: () => null };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.CSS = { escape: (v) => String(v) };
  const svg = fakeEl();
  const host = fakeEl({ clientWidth: 1400 });
  const bar = fakeEl({ offsetWidth: 400, offsetHeight: 36 });
  const changes = [];
  const canvas = new InteractiveCanvas({ svgEl: svg, hostEl: host, nodeBarEl: bar, calloutEl: null, onGraphChange: (g, reason) => changes.push(reason) });
  canvas.setGraph(graph, null, annotations);
  return { canvas, svg, host, bar, win, doc, changes };
}

const twoNodes = () => ({
  nodes: [
    { id: "a", type: "service", label: "A", x: 0, y: 0, config: {} },
    { id: "b", type: "database", label: "B", x: 360, y: 0, config: {} },
  ],
  edges: [],
});

// ================================================================ Part A

test("A1 · a challenge report is judged against the ticket captured at dispatch", () => {
  const flight = { gen: 3, levelId: "07-job-scheduler", sig: "sig-1", usedReference: true };
  assert.equal(classifyEvalResponse(flight, { gen: 3, levelId: "07-job-scheduler", sig: "sig-1" }), "fresh");
  assert.equal(classifyEvalResponse(flight, { gen: 3, levelId: "07-job-scheduler", sig: "sig-2" }), "stale", "edited mid-flight");
  assert.equal(classifyEvalResponse(flight, { gen: 4, levelId: "07-job-scheduler", sig: "sig-1" }), "discard", "Reset / Reference on the same level");
  assert.equal(classifyEvalResponse(flight, { gen: 3, levelId: "08-rate-limiter", sig: "sig-1" }), "discard", "another level");
  assert.equal(classifyEvalResponse(null, { gen: 0, levelId: "x", sig: "s" }), "discard");

  // Rewards follow the CAPTURED reference flag: a Reference run never pays out, whatever the board is now.
  const report = { xpEarned: 300, stars: 3 };
  const preview = evalRewards({ report, prev: { xp: 100, stars: 1 }, usedReference: true, hasSolution: true, xpReward: 300 });
  assert.deepEqual({ preview: preview.preview, xpDelta: preview.xpDelta, progress: preview.progress, label: preview.xpLabel }, { preview: true, xpDelta: 0, progress: null, label: "Reference preview" });
  const own = evalRewards({ report, prev: { xp: 100, stars: 1 }, usedReference: false, hasSolution: true, xpReward: 300 });
  assert.equal(own.preview, false);
  assert.equal(own.xpDelta, 200);
  assert.equal(own.xpLabel, "+200 XP");
  assert.deepEqual(own.progress, { stars: 3, xp: 300 });
  assert.equal(evalRewards({ report: { xpEarned: 100, stars: 1 }, prev: { xp: 300, stars: 3 }, xpReward: 300 }).progress.xp, 300, "progress never goes backwards");
  assert.equal(evalRewards({ report, prev: {}, usedReference: true, hasSolution: false, xpReward: 300 }).preview, false, "the sandbox has no reference to preview");

  const run = fnSource(read("app.js"), "runChallenges");
  assert.match(run, /const flight = \{ gen: gate\.generation, levelId: level\.id, sig: graphSignature\(appState\.graph\), usedReference: appState\.usedReference \};/);
  assert.match(run, /if \(verdict === "discard"\) return;/);
  assert.match(run, /usedReference: flight\.usedReference/);
  assert.match(run, /appState\.evalSig = flight\.sig;/);
  // After the request is dispatched, the live flag is never consulted again.
  assert.doesNotMatch(run.slice(run.indexOf("await api(")), /appState\.usedReference/);
});

test("A2 · Run challenges leaves the pending live sync alone; graph writes are serialized and replies ordered", async () => {
  const app = read("app.js");
  assert.doesNotMatch(app, /supersedeSync/);
  const run = fnSource(app, "runChallenges");
  assert.doesNotMatch(run, /cancelPendingSync|clearTimeout|syncTimer/);

  // The serial queue: tasks start strictly in order, one at a time, even when an earlier one is slow or fails.
  const enqueue = createSerialQueue();
  const log = [];
  let active = 0;
  const task = (name, ms, fail = false) => async () => {
    assert.equal(active, 0, `${name} starts alone`);
    active++;
    log.push(`start:${name}`);
    await new Promise((r) => setTimeout(r, ms));
    active--;
    log.push(`end:${name}`);
    if (fail) throw new Error(name);
    return name;
  };
  const a = enqueue(task("sync-1", 25));
  const b = enqueue(task("send", 1, true));
  const c = enqueue(task("sync-2", 1));
  assert.equal(await a, "sync-1");
  await assert.rejects(b, /send/);
  assert.equal(await c, "sync-2");
  assert.deepEqual(log, ["start:sync-1", "end:sync-1", "start:send", "end:send", "start:sync-2", "end:sync-2"]);

  // The revision gate: a late reply never overwrites a newer one, and a level load invalidates everything in flight.
  const gate = createRevisionGate();
  const t1 = gate.ticket();
  const t2 = gate.ticket();
  assert.ok(t2.rev > t1.rev);
  assert.equal(gate.accept(t2), true);
  assert.equal(gate.accept(t1), false, "the older sync reply is dropped");
  const t3 = gate.ticket();
  gate.bumpGeneration();
  assert.equal(gate.isCurrent(t3), false);
  assert.equal(gate.accept(t3), false, "a reply for the previous board is dropped");
  assert.equal(gate.accept(gate.ticket()), true);

  assert.match(fnSource(app, "syncNow"), /const ticket = gate\.ticket\(\);[\s\S]*gate\.accept\(ticket\)/);
  assert.match(fnSource(app, "sendToWorkspace"), /enqueueWs\(/);
  assert.match(fnSource(app, "loadLevel"), /enqueueWs\(/);
});

test("A3 · schema / SQL console / probe replies cannot land on the wrong node, element or level", () => {
  const app = read("app.js");
  const apply = app.slice(app.indexOf("onApplySchema: async"), app.indexOf("onRunSql: async"));
  // A failed DDL returns before anything is committed to the node or the draft.
  const failAt = apply.indexOf("if (res.ok !== true)");
  const commitAt = apply.indexOf("node.config.schemaSql = schemaSql;");
  assert.ok(failAt > 0 && commitAt > failAt, "schemaSql is only written after the ok check");
  assert.match(apply.slice(failAt, commitAt), /return;/);
  assert.equal(apply.split("node.config.schemaSql = schemaSql;").length, 2, "exactly one write of schemaSql");
  assert.doesNotMatch(apply, /cancelPendingSync|clearTimeout/);
  assert.match(apply, /gen !== gate\.generation/);

  const probe = fnSource(app, "runProbe");
  assert.match(probe, /const gen = gate\.generation;/);
  assert.match(probe, /const levelId = appState\.currentLevel\?\.id;/);
  assert.match(probe, /if \(!res \|\| stale\(\)\) return;/);

  // SQL console: the exact element, its node and the workspace generation all have to match.
  const el = (nodeId, isConnected = true) => ({ isConnected, dataset: { nodeId } });
  const out = el("db");
  assert.equal(canWriteSqlOutput({ outEl: out, nodeId: "db", gen: 2 }, 2), true);
  assert.equal(canWriteSqlOutput({ outEl: el("db", false), nodeId: "db", gen: 2 }, 2), false, "the inspector was re-rendered");
  assert.equal(canWriteSqlOutput({ outEl: el("authz"), nodeId: "db", gen: 2 }, 2), false, "another node's console");
  assert.equal(canWriteSqlOutput({ outEl: out, nodeId: "db", gen: 2 }, 3), false, "another level / reset");
  assert.equal(canWriteSqlOutput({ outEl: null, nodeId: "db", gen: 2 }, 2), false);
  const insp = read("inspector.js");
  assert.match(insp, /id="insp-sql-output" data-node-id="\$\{esc\(node\.id\)\}"/);
  assert.match(insp, /const target = \{ outEl, nodeId: node\.id, gen: [^}]+\};\s*const res = await onRunSql/);
});

test("A4 · live request counters come from accepted traces, not from animation frames", () => {
  const trace = (ids) => ({ status: 202, hops: ids.map((toId, i) => ({ toId, fromId: i ? ids[i - 1] : "cli", status: "ok" })) });
  const delta = liveHitDelta([trace(["a", "b"]), trace(["a", "ghost"])], (id) => id !== "ghost");
  assert.deepEqual([...delta], [["a", 2], ["b", 1]]);

  const { canvas } = makeCanvas(twoNodes());
  // Five rapid Sends: each one would cancel the previous animation. No frame ever runs here at all.
  for (let i = 0; i < 5; i++) canvas.recordLiveHits([trace(["a", "b"])]);
  assert.equal(canvas.hitCounts.get("a"), 5);
  assert.equal(canvas.hitCounts.get("b"), 5);
  canvas.clearFx(); // cancelling animations never touches the counters
  assert.equal(canvas.hitCounts.get("a"), 5);

  const src = read("canvas.js");
  const packet = src.slice(src.indexOf("async runPacket("), src.indexOf("async playTraces("));
  assert.doesNotMatch(packet, /hitCounts/, "the animation loop no longer counts");
  const app = read("app.js");
  assert.match(fnSource(app, "afterTraffic"), /canvas\.recordLiveHits\(traces\);/);
  assert.match(app, /afterTraffic\(\{ traces: \[res\.trace\] \}\)/);
  assert.match(app, /afterTraffic\(\{ traces: res\.traces \}\)/);
  assert.match(app, /afterTraffic\(\{ quiet: true, traces: \[msg\.trace\] \}\)/);
});

test("A4 · a challenge replay aborts cleanly once its replay token is superseded", () => {
  const app = read("app.js");
  const watch = fnSource(app, "watchFail");
  assert.match(watch, /const token = \+\+replayGen;\s*await canvas\.animateTrace\(result\.trace, \{ replay: true \}\);/);
  assert.match(watch, /if \(token !== replayGen \|\| appState\.lastTrace !== result\.trace\) return;/);
  assert.ok(watch.indexOf("token !== replayGen") < watch.indexOf("canvas.setSpotlight"), "the guard runs before the spotlight is drawn");
  // Every documented invalidation bumps the token: graph edit, dismiss / live Send (clearReplay), hop selection.
  assert.match(fnSource(app, "commitGraph"), /replayGen\+\+/);
  assert.match(fnSource(app, "clearReplay"), /^function clearReplay\(\) \{\s*replayGen\+\+;/);
  assert.match(fnSource(app, "selectHop"), /replayGen\+\+/);
  assert.match(fnSource(app, "afterTraffic"), /clearReplay\(\);/);
});

test("A5 · saved draft geometry is validated: nothing but finite numbers reaches the SVG", () => {
  assert.equal(finiteNum("12"), 0);
  assert.equal(finiteNum(NaN, 7), 7);
  assert.equal(finiteNum(Infinity), 0);
  assert.equal(finiteNum(1e12), GEOMETRY_LIMIT);
  assert.equal(finiteNum(-1e12), -GEOMETRY_LIMIT);

  const evil = `0"><script>alert(1)</script><g x="`;
  const graph = sanitizeGraph({
    nodes: [
      { id: "a", type: "service", label: "A", x: evil, y: { toString: () => evil }, config: "nope" },
      { id: "b", type: "database", label: ["x"], x: 120.5, y: Infinity },
      { id: "a", type: "service", x: 1, y: 1 }, // duplicate id
      { id: 7, type: "service", x: 1, y: 1 }, // non-string id
      null,
    ],
    edges: [{ id: "e1", from: "a", to: "b", label: 5 }, { id: "e2", from: "a", to: "gone" }, { id: "e3", from: "a", to: "a" }, "junk"],
  });
  assert.deepEqual(graph.nodes.map((n) => [n.id, n.x, n.y]), [["a", 0, 0], ["b", 120.5, 0]]);
  assert.deepEqual(graph.nodes[0].config, {});
  assert.equal(graph.nodes[1].label, "");
  assert.deepEqual(graph.edges.map((e) => e.id), ["e1"], "dangling and self wires are dropped");
  assert.deepEqual(sanitizeGraph(null), { nodes: [], edges: [] });

  const ann = sanitizeAnnotations({
    frames: [{ id: "f1", x: 10, y: evil, w: 200, h: "9", label: 3, style: evil }, { id: "f2", x: evil, w: 10 }],
    texts: [{ id: "t1", x: evil, y: 4, text: "<b>hi</b>" }, { id: "t2", x: 0, y: 0, text: 12 }],
    strokes: [
      { id: "s1", color: evil, points: [[0, 0], [evil, 3], [5, NaN], [9, 9], "x", [1]] },
      { id: "s2", points: [[1, 1]] },
      { id: "s3", points: evil },
    ],
  });
  assert.deepEqual(ann.frames, [{ id: "f1", x: 10, y: 0, w: 200, h: 48, label: "3", style: "dashed" }]);
  assert.deepEqual(ann.texts, [{ id: "t1", x: 0, y: 4, text: "<b>hi</b>" }]);
  assert.deepEqual(ann.strokes.map((s) => s.points), [[[0, 0], [9, 9]]]);
  assert.deepEqual(sanitizeDraft({ graph: null, annotations: 5 }), { graph: { nodes: [], edges: [] }, annotations: { frames: [], texts: [], strokes: [] } });
  assert.deepEqual(normalizeAnnotations({ frames: [{ id: "f", x: 1, y: 2, w: 100, h: 60 }] }).frames[0], { id: "f", x: 1, y: 2, w: 100, h: 60, label: "Zone", style: "dashed" });

  // End to end: even if a malformed graph reaches the canvas directly, the rendered SVG is clean.
  const { canvas, svg } = makeCanvas(
    { nodes: [{ id: "a", type: "service", label: "A", x: evil, y: evil, config: {} }], edges: [] },
    { annotations: { frames: [{ id: "f1", x: 0, y: evil, w: 90, h: evil }], texts: [{ id: "t1", x: evil, y: evil, text: "note" }], strokes: [{ id: "s1", points: [[0, 0], [evil, 1], [4, 4]] }] } }
  );
  const html = ["#frames-layer", "#nodes-layer", "#annot-layer"].map((id) => svg.querySelector(id).innerHTML).join("");
  assert.doesNotMatch(html, /<script|alert\(1\)/);
  assert.match(html, /data-node-id="a" transform="translate\(0, 0\)"/);
  assert.equal(canvas.annotations.texts[0].x, 0);

  const app = read("app.js");
  assert.match(fnSource(app, "loadSavedGraph"), /sanitizeGraph\(raw\)/);
  assert.match(fnSource(app, "loadSavedBoard"), /sanitizeAnnotations\(b\.annotations\)/);
});

test("A5 · addEdge refuses endpoints that no longer exist", () => {
  const { canvas, changes } = makeCanvas(twoNodes());
  assert.equal(canvas.addEdge("a", "gone"), null);
  assert.equal(canvas.addEdge("gone", "b"), null);
  assert.equal(canvas.addEdge("a", "a"), null);
  assert.equal(canvas.graph.edges.length, 0);
  assert.deepEqual(changes, []);

  // Click-click wiring where the source was undone in between: the click on the target is a no-op.
  canvas.setMode("connect", "a");
  canvas.graph.nodes = canvas.graph.nodes.filter((n) => n.id !== "a"); // undo removed the source
  assert.equal(canvas.addEdge(canvas.connectFromId, "b"), null);
  assert.equal(canvas.graph.edges.length, 0);

  const ok = makeCanvas(twoNodes());
  assert.ok(ok.canvas.addEdge("a", "b"));
  assert.deepEqual(ok.changes, ["connect"]);
});

test("A6 · Space still activates a focused button inside #canvas-wrap", () => {
  // Focus on a control: native activation survives unless the hold became a real pan.
  assert.deepEqual(spaceKeyPolicy({ onControl: true, onStage: true }), { suppressKeydown: false, suppressKeyup: false, blurAfterPan: false });
  assert.deepEqual(spaceKeyPolicy({ onControl: true, onStage: true, panned: true }), { suppressKeydown: true, suppressKeyup: true, blurAfterPan: true });
  // Focus on the SVG canvas / the page body: Space is purely the pan modifier.
  assert.deepEqual(spaceKeyPolicy({ onControl: false, onStage: true }), { suppressKeydown: true, suppressKeyup: true, blurAfterPan: false });
  // Focus on a drawer / topbar button: untouched.
  assert.deepEqual(spaceKeyPolicy({ onControl: true, onStage: false }), { suppressKeydown: false, suppressKeyup: false, blurAfterPan: false });

  // Through the real key handlers.
  const { canvas, svg, host, win, doc } = makeCanvas(twoNodes());
  const press = (type) => {
    const ev = { code: "Space", repeat: false, prevented: false, preventDefault: () => (ev.prevented = true) };
    win.emit(type, ev);
    return ev.prevented;
  };
  const button = { tagName: "BUTTON", closest: (sel) => (/\bbutton\b/.test(sel) ? button : null), blur() {} };
  host.contains = (el) => el === button || el === svg;

  doc.activeElement = button; // e.g. the Send button in the live dock
  assert.equal(press("keydown"), false, "keydown reaches the button");
  assert.equal(canvas.spaceHeld, true, "Space + drag still pans from here");
  assert.equal(press("keyup"), false, "keyup (the click) reaches the button");

  doc.activeElement = svg; // focus on the canvas itself
  assert.equal(press("keydown"), true);
  assert.equal(press("keyup"), true);

  doc.activeElement = button; // the hold is used for a real pan: the button must not fire afterwards
  press("keydown");
  canvas.panned = true;
  assert.equal(press("keyup"), true);
  assert.equal(canvas.spaceHeld, false);
});

test("A7 · pointercancel rolls the gesture back instead of committing it", () => {
  // A wire hovering a valid target: pointerup would connect, pointercancel must not.
  const wire = () => ({ fromId: "a", pointerId: 1, sx: 0, sy: 0, x: 400, y: 20, hoverId: "b", startX: 0, startY: 0, moved: true, fallback: "connect" });
  const up = makeCanvas(twoNodes());
  up.canvas.wire = wire();
  up.svg.emit("pointerup", { pointerId: 1 });
  assert.equal(up.canvas.graph.edges.length, 1, "pointerup commits (control case)");

  const c = makeCanvas(twoNodes());
  c.canvas.wire = wire();
  c.canvas.render();
  assert.match(c.svg.querySelector("#overlay-layer").innerHTML, /sd-rubber/);
  c.svg.emit("pointercancel", { pointerId: 1 });
  assert.equal(c.canvas.wire, null);
  assert.equal(c.canvas.graph.edges.length, 0, "no wire is committed");
  assert.deepEqual(c.changes, []);
  assert.equal(c.canvas.mode, "select");
  assert.doesNotMatch(c.svg.querySelector("#overlay-layer").innerHTML, /sd-rubber/, "the rubber band is gone");

  // Another pointer's cancel leaves the gesture alone.
  c.canvas.wire = wire();
  c.svg.emit("pointercancel", { pointerId: 99 });
  assert.ok(c.canvas.wire);
  assert.equal(c.canvas.cancelGesture(), "wire");

  // A node drag snaps back to where it started.
  const d = makeCanvas(twoNodes());
  d.canvas.sel = [{ kind: "node", id: "a" }];
  const origins = d.canvas.originsOf([{ kind: "node", id: "a" }]);
  d.canvas.drag = { pointerId: 2, moved: true, origins, hit: { kind: "node", id: "a" } };
  d.canvas.applyDelta(origins, 240, 96);
  assert.equal(d.canvas.nodeById("a").x, 240);
  d.svg.emit("pointercancel", { pointerId: 2 });
  assert.deepEqual([d.canvas.nodeById("a").x, d.canvas.nodeById("a").y], [0, 0]);
  assert.deepEqual(d.changes, [], "no move is recorded");

  // A half-drawn frame / pen stroke is discarded; a frame resize is restored; a marquee is dropped.
  const f = makeCanvas(twoNodes(), { annotations: { frames: [{ id: "f1", x: 0, y: 0, w: 120, h: 96 }], texts: [], strokes: [] } });
  f.canvas.draw = { kind: "pen", pointerId: 3, points: [[0, 0], [5, 5], [9, 9], [20, 20]] };
  f.svg.emit("pointercancel", { pointerId: 3 });
  assert.equal(f.canvas.draw, null);
  assert.equal(f.canvas.annotations.strokes.length, 0);
  f.canvas.draw = { kind: "frame", pointerId: 3, x0: 0, y0: 0, x1: 300, y1: 300 };
  f.svg.emit("pointercancel", { pointerId: 3 });
  assert.equal(f.canvas.annotations.frames.length, 1);
  const frame = f.canvas.annotations.frames[0];
  f.canvas.resize = { id: "f1", pointerId: 4, moved: true, ow: frame.w, oh: frame.h };
  frame.w = 600;
  frame.h = 480;
  f.svg.emit("pointercancel", { pointerId: 4 });
  assert.deepEqual([frame.w, frame.h], [120, 96]);
  f.canvas.sel = [{ kind: "node", id: "a" }, { kind: "node", id: "b" }];
  f.canvas.marquee = { pointerId: 5, x0: 0, y0: 0, x1: 900, y1: 900, moved: true, base: [] };
  f.svg.emit("pointercancel", { pointerId: 5 });
  assert.equal(f.canvas.marquee, null);
  assert.deepEqual(f.canvas.sel, []);
  assert.deepEqual(f.changes, []);

  const src = read("canvas.js");
  assert.doesNotMatch(src, /addEventListener\("pointercancel", endDrag\)/);
  assert.match(src, /addEventListener\("pointercancel", \(ev\) => this\.cancelGesture\(ev\.pointerId\)\)/);
});

test("A8 · PNG export commits an open note editor and caps the bitmap at 4096px a side", () => {
  assert.equal(PNG_MAX_SIDE, 4096);
  assert.deepEqual(pngExportSize(800, 600, 2), { width: 1600, height: 1200, scale: 2, capped: false, maxSide: 4096 });
  const huge = pngExportSize(40000, 900, 2); // two notes 40 000px apart
  assert.equal(huge.width, 4096);
  assert.ok(huge.height >= 1 && huge.height <= 4096);
  assert.equal(huge.capped, true);
  assert.ok(Math.abs(huge.width / huge.height - 40000 / 900) < 1, "aspect ratio survives the cap");
  const tall = pngExportSize(300, 90000, 2);
  assert.ok(tall.width >= 1 && tall.height === 4096);
  for (const [w, h] of [[1, 1], [4096, 4096], [5000, 5000], [1e9, 1e9], [NaN, 10]]) {
    const s = pngExportSize(w, h, 2);
    assert.ok(s.width >= 1 && s.width <= 4096 && s.height >= 1 && s.height <= 4096, `${w}×${h} stays within bounds`);
  }

  const exp = read("export.js");
  const png = exp.slice(exp.indexOf("export async function exportBoardPng"));
  assert.ok(png.indexOf("canvas.closeEditor(true)") > 0 && png.indexOf("canvas.closeEditor(true)") < png.indexOf("serializeBoardSvg(canvas)"), "the editor is committed before the SVG is serialised");
  assert.match(png, /cv\.width = size\.width;\s*cv\.height = size\.height;/);
  const app = read("app.js");
  assert.match(fnSource(app, "exportPng"), /canvas\.closeEditor\(true\);/);
  assert.match(fnSource(app, "exportExcalidraw"), /canvas\.closeEditor\(true\);[\s\S]*downloadExcalidraw\(canvas\.graph, canvas\.annotations, name\)/);

  // closeEditor(true) really commits the text being typed.
  const { canvas, changes } = makeCanvas(twoNodes(), { annotations: { frames: [], texts: [{ id: "t1", x: 10, y: 10, text: "old" }], strokes: [] } });
  const note = canvas.annotations.texts[0];
  const input = { value: "10k QPS × 2 KB", remove() {} };
  canvas.editor = { el: input, kind: "text", id: "t1", finish: (ok) => ((canvas.editor = null), ok && ((note.text = input.value), canvas.changed("annotate"))) };
  canvas.closeEditor(true);
  assert.equal(note.text, "10k QPS × 2 KB");
  assert.equal(canvas.editor, null);
  assert.deepEqual(changes, ["annotate"]);
});

test("A9 · Copy cURL keeps existing %XX escapes and only encodes what is unsafe", () => {
  assert.equal(encodeCurlPath("/v1/files/my%20report.pdf"), "/v1/files/my%20report.pdf", "%20 is not double-encoded");
  assert.equal(encodeCurlPath("/v1/files/my report.pdf"), "/v1/files/my%20report.pdf", "a raw space is encoded");
  assert.equal(encodeCurlPath("/a%2Fb/c%2fd"), "/a%2Fb/c%2fd");
  assert.equal(encodeCurlPath("/100%/x%zz"), "/100%25/x%25zz", "a stray % is not an escape");
  assert.equal(encodeCurlPath("/café/%C3%A9"), "/caf%C3%A9/%C3%A9");
  assert.equal(encodeCurlPath("/a\uD800b"), "/a%EF%BF%BDb", "a lone surrogate never throws");

  const draft = { method: "GET", path: "/v1/jobs/a%20b c?owner=al ice", headersText: "{}", bodyText: "{}" };
  const curl = buildCurl(draft, "http://127.0.0.1:4242", "ws_1");
  assert.match(curl, /'http:\/\/127\.0\.0\.1:4242\/sandbox\/v1\/jobs\/a%20b%20c\?owner=al%20ice'/);
  assert.doesNotMatch(curl, /%25/);
  assert.equal(buildCurlCommand, buildCurl);
});

test("A10 · narrow viewports stack the stage over the drawer instead of crushing the canvas", () => {
  const css = read("styles.css");
  assert.match(css, /\.workspace \{ display: grid; grid-template-columns: minmax\(0, 1fr\) clamp\(372px, 30vw, 468px\);/, "the wide layout is unchanged");
  const m = /@media \(max-width: 720px\) \{([\s\S]*?)\n\}/.exec(css);
  assert.ok(m, "a max-width: 720px media query exists");
  const block = m[1];
  assert.match(block, /\.workspace \{[^}]*grid-template-columns: minmax\(0, 1fr\);[^}]*grid-template-rows:[^}]*48vh[^}]*52vh/);
  assert.doesNotMatch(block, /372px/);
  assert.match(block, /\.stage-pane \{[^}]*min-height: 48vh/);
  assert.match(block, /\.studio-drawer \{[^}]*height: 52vh/);
});

test("A11 · an SSE `evicted` notice re-syncs the graph automatically", () => {
  const app = read("app.js");
  assert.match(app, /es\.addEventListener\("evicted", /);
  const handler = fnSource(app, "onWorkspaceEvicted");
  assert.match(handler, /msg\.workspaceId !== WORKSPACE_ID\) return;/, "another tab's eviction is ignored");
  assert.match(handler, /await syncNow\(\);/);
  assert.match(fnSource(app, "syncNow"), /"\/api\/workspace\/sync", "POST", \{ levelId: appState\.currentLevel\.id, graph: appState\.graph \}/);
});

// ================================================================ Part B

test("B1 · a passing live Send through the failed component clears its stale FAIL pill", () => {
  const pass = { status: 202, violations: [], hops: [{ fromId: "cli", toId: "api" }, { fromId: "api", toId: "w1", action: "JOB_DONE" }] };
  assert.equal(tracePassed(pass), true);
  assert.equal(tracePassed({ status: 500, hops: [] }), false);
  assert.equal(tracePassed({ status: 200, violations: [{ code: "DUP" }], hops: [] }), false);
  assert.equal(tracePassed({ status: 404, hops: [] }), false);
  assert.equal(shouldClearFailMark("w1", [pass]), true);
  assert.equal(shouldClearFailMark("db", [pass]), false, "the request never touched that component");
  assert.equal(shouldClearFailMark("w1", [{ ...pass, status: 503 }]), false, "a failing request keeps the pill");
  assert.equal(shouldClearFailMark("w1", [{ ...pass, violations: [{ code: "X" }] }]), false);
  assert.equal(shouldClearFailMark("w1", [{ ...pass, status: 500 }, pass]), true, "one passing burst request is enough");
  assert.equal(shouldClearFailMark(null, [pass]), false);

  const { canvas, svg } = makeCanvas({ nodes: [{ id: "api", type: "service", label: "Job API", x: 0, y: 0, config: {} }, { id: "w1", type: "worker", label: "Worker 1", x: 360, y: 0, config: {} }], edges: [] });
  canvas.setFailMark("w1");
  assert.match(svg.querySelector("#nodes-layer").innerHTML, />FAIL</);
  assert.equal(canvas.clearFailMarkIfPassed([{ ...pass, status: 500 }]), false);
  assert.equal(canvas.failNodeId, "w1");
  assert.equal(canvas.clearFailMarkIfPassed([pass]), true);
  assert.equal(canvas.failNodeId, null);
  assert.doesNotMatch(svg.querySelector("#nodes-layer").innerHTML, />FAIL</);
  assert.match(fnSource(read("app.js"), "afterTraffic"), /canvas\.clearFailMarkIfPassed\(traces\);/);
});

test("B2 · selecting Job API never parks the node bar on `INSERT job`", () => {
  const starter = clone(levelByCode("P01").starterGraph);
  assert.ok(starter.edges.some((e) => e.label === "INSERT job"), "the P01 baseline has the `INSERT job` wire");
  const { canvas, bar } = makeCanvas(starter);
  const api = canvas.graph.nodes.find((n) => n.label === "Job API");
  const insert = canvas.labelPos.get(canvas.graph.edges.find((e) => e.label === "INSERT job").id).rect;
  assert.ok(insert.y2 <= api.y, "`INSERT job` sits above Job API");
  canvas.setSelected({ kind: "node", id: api.id });
  assert.equal(bar.classList.contains("hidden"), false);

  // The bar's box in world coordinates (zoom 1; `left` is its centre because of translateX(-50%)).
  const left = parseFloat(bar.style.left);
  const top = parseFloat(bar.style.top);
  const box = { x1: left - 200 - canvas.pan.x, x2: left + 200 - canvas.pan.x, y1: top - canvas.pan.y, y2: top + 36 - canvas.pan.y };
  assert.ok(box.y1 >= api.y + NODE_H, "the bar sits below Job API");
  const captions = [...canvas.labelPos.values()].map((p) => p.rect);
  assert.equal(captions.length, canvas.graph.edges.filter((e) => e.label).length, "every rendered caption is checked");
  assert.equal(barCovers(box, canvas.graph.nodes.filter((n) => n.id !== api.id), captions), false, "it covers no caption and no other card");
  assert.ok(box.x1 < api.x + NODE_W && box.x2 > api.x, "and still hangs off its own node");

  // Pure placement: above when clear; below when a caption is above; slid sideways when both are busy.
  const base = { cx: 300, halfW: 200, h: 36, aboveY: 54, belowY: 188, anchor: { x1: 217, x2: 383 } };
  assert.deepEqual(chooseBarPlacement({ ...base }), { side: "above", cx: 300, cost: 0 });
  const captionAbove = { x1: 380, x2: 455, y1: 60, y2: 78 };
  assert.equal(chooseBarPlacement({ ...base, labelRects: [captionAbove] }).side, "below");
  const busy = chooseBarPlacement({ ...base, labelRects: [captionAbove, { x1: 390, x2: 446, y1: 180, y2: 198 }] });
  assert.equal(busy.side, "below");
  assert.equal(busy.cost, 0);
  assert.ok(busy.cx + 200 < 390, "slid left of the caption below");
  assert.equal(chooseBarPlacement({ ...base, aboveOffStage: true }).side, "below");
  // The pinned flip rule is still the first decision.
  assert.match(read("canvas.js"), /barBelow = above < this\.insets\.top - 6 \|\| \(covers\(above\) && !covers\(below\)\);/);
});

test("B3 · the comet's action pill rides above the static wire caption band", () => {
  assert.equal(ACTION_PILL_LIFT, 26);
  const src = read("canvas.js");
  assert.doesNotMatch(src, /p\.y - 21\b/);
  assert.match(src, /let pillLift = ACTION_PILL_LIFT;/);
  assert.match(src, /\(p\.y - pillLift\)\.toFixed\(1\)/);

  // P01: `Pull job` sits `y - 12` above the Queue → Worker wire that the JOB_DONE comet flies along.
  const { canvas } = makeCanvas(clone(levelByCode("P01").starterGraph));
  const edge = canvas.graph.edges.find((e) => e.label === "Pull job");
  const pts = canvas.routedEdges.get(edge.id);
  const caption = canvas.labelPos.get(edge.id).rect;
  const wireY = pts[0].y;
  assert.equal(Math.round(wireY - (caption.y1 + caption.y2) / 2), LABEL_ATTACH_GAP, "the caption rides y - 12 above its wire");
  const pillW = labelWidth("JOB_DONE") + 4;
  const lift = actionPillLift(pts, pillW, canvas.placedLabels);
  assert.ok(lift >= ACTION_PILL_LIFT);
  assert.equal(lift, ACTION_PILL_LIFT_CLEAR);
  assert.ok(wireY - lift + 10 < caption.y1, "the pill's bottom edge clears the caption's top edge all the way along");
  // A wire with nothing above it keeps the standard y - 26 lift.
  assert.equal(actionPillLift(pts, pillW, []), 26);
  assert.equal(actionPillLift([{ x: 0, y: 900 }, { x: 300, y: 900 }], pillW, canvas.placedLabels), 26);
});

test("B4 · typography polish: watermark contrast, Closed-Book pill, uniform Pattern Map rows", () => {
  const css = read("styles.css");
  assert.match(css, /:root\[data-theme="dark"\] \.canvas-empty \{ color: var\(--ink-2\); opacity: 0\.72; \}/);
  assert.match(css, /:root\[data-theme="dark"\] \.sd-edge-label \{ fill: /);
  assert.match(css, /:root\[data-theme="dark"\] \.sd-node-note \{ fill: /);

  // Closed book: a pill beside the timer, never a trailing ` · ` inside the wrapping eyebrow.
  const runner = read("runner.js");
  assert.doesNotMatch(runner, /` · <span class="cb-tag">/);
  assert.match(runner, /<span class="kicker">\$\{esc\(level\.code\)\} · \$\{esc\(level\.axis\)\}<\/span>\$\{cb \? `<span class="mission-cb"><span class="cb-tag">Closed book<\/span>\$\{drillPillHtml\(cb\.drill\)\}<\/span>` : ""\}/);
  assert.match(css, /\.cb-tag \{[^}]*border-radius: 10px;[^}]*white-space: nowrap;/);
  assert.match(css, /\.mission-cb \{[^}]*flex: none;/);

  // Pattern Map: stretched rows and a two-line axis slot on every card.
  assert.match(css, /\.levels-grid \{[^}]*align-items: stretch;/);
  assert.match(css, /\.map-axis \{ min-height: calc\(2 \* 1\.35em\); \}/);
  assert.match(read("app.js"), /class="level-card-axis map-axis"/);
});

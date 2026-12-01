import { InteractiveCanvas, NODE_CATALOG, NODE_TYPE_MAP, emptyAnnotations, normalizeAnnotations } from "./canvas.js";
import { renderInspectorPane, updateInspectorLive, setInspectorTab, resetInspectorMemo } from "./inspector.js";
import { renderMissionPane, renderTracePane, refreshDraftUi, setActiveHop, updateDrillPill } from "./runner.js";
import { DRILL_SECONDS, blankGraph, formatClock, levelContract, levelNodeDefaults, levelSchemaFor } from "./closedbook.js";
import {
  esc,
  validateDraft,
  buildCurl,
  statusClass,
  splitPathQuery,
  foldQueryIntoPath,
  createDraftStore,
  isSavedGraph,
  sanitizeGraph,
  sanitizeAnnotations,
  classifyEvalResponse,
  evalRewards,
  createRevisionGate,
  createSerialQueue,
} from "./util.js";
import { icon } from "./icons.js";
import { computeMastery, diffAgainstReference, graphSignature, RANKS } from "./learn.js";
import { downloadExcalidraw, exportBoardPng, exportFileBase } from "./export.js";
import { sound } from "./sound.js";
import { renderBackpack, resolveStamp, stampLockHint } from "./backpack.js";
import { createLiveAppController } from "./live-app.js";

const PROGRESS_KEY = "know_cap_progress_v1";
const THEME_KEY = "know_cap_theme";
const GRAPH_KEY = "know_cap_graph_v1:";
const BOARD_KEY = "know_cap_board_v1:"; // per level: { annotations, usedReference, closedBook }
const WORKSPACE_KEY = "know_cap_workspace_id"; // sessionStorage: one runtime workspace per browser tab
const LAST_LEVEL_KEY = "know_cap_last_level";
const HISTORY_LIMIT = 50;
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- storage

const store = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // quota / private mode: persistence is best-effort
    }
  },
};

/**
 * Every tab owns its own server-side runtime. The id lives in sessionStorage (survives reloads,
 * not shared across tabs) and rides on every API call as `X-Workspace-Id`.
 */
function tabWorkspaceId() {
  const fresh = () => `ws_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  try {
    let id = sessionStorage.getItem(WORKSPACE_KEY);
    // A duplicated tab inherits sessionStorage: a navigation of type "navigate" with an opener-less
    // copy cannot be told apart reliably, so the id is only reused on reload / back-forward.
    const nav = performance.getEntriesByType?.("navigation")?.[0]?.type;
    if (!id || !/^[A-Za-z0-9_.:-]{1,64}$/.test(id) || (nav && nav !== "reload" && nav !== "back_forward")) {
      id = fresh();
      sessionStorage.setItem(WORKSPACE_KEY, id);
    }
    return id;
  } catch {
    return fresh();
  }
}
const WORKSPACE_ID = tabWorkspaceId();

/** Canvas drafts are per tab (sessionStorage, keyed by workspace + level) with localStorage as the fresh-visit fallback. */
const drafts = createDraftStore({
  session: (() => {
    try {
      return window.sessionStorage;
    } catch {
      return null;
    }
  })(),
  local: (() => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  })(),
  workspaceId: WORKSPACE_ID,
});

const appState = {
  levels: [],
  currentLevel: null,
  graph: { nodes: [], edges: [] },
  annotations: emptyAnnotations(), // frames / text notes / ink — whiteboard only, never sent to the runtime
  liveState: null,
  selected: null, // the single selected item (null when nothing or several are selected)
  selCount: 0,
  activeTab: "mission",
  evaluation: null,
  evalSig: null, // structural signature of the graph the evaluation ran against
  staleShown: false,
  usedReference: false, // this attempt loaded the Reference design: runs are previews, no stars / XP
  closedBook: false, // Closed-Book Mode: started from a blank whiteboard (drill timer + contract card)
  contractOpen: true,
  replay: null, // { title } while an isolated challenge trace is on the canvas
  inspectNews: false,
  lastTrace: null,
  burst: null, // { traces, idx }
  activeHop: -1,
  editorOpen: false,
  progress: store.get(PROGRESS_KEY, {}) || {},
  reqDraft: { method: "POST", path: "/v1/jobs", headersText: "{}", bodyText: "{}" },
  activePresetIdx: 0,
  reveals: {},
  loop: {},
  diffs: null,
  kbdFocus: "canvas",
  busy: false,
};

// ---------------------------------------------------------------- toast + api

let toastTimer = null;
function showToast(msg, { ms = 2600, tone = "info" } = {}) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.dataset.tone = tone;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), tone === "error" ? Math.max(ms, 4200) : ms);
}

function hideToast() {
  clearTimeout(toastTimer);
  $("toast")?.classList.remove("show");
}

/**
 * JSON fetch wrapper. Checks `res.ok`; on any failure shows a clear error toast and resolves to
 * null so callers can simply bail. `allowError` returns the server's {ok:false,error} body instead
 * (used where the UI renders the error inline, e.g. SQL errors).
 */
async function api(url, method = "GET", body = null, { allowError = false } = {}) {
  const opts = { method, headers: { "X-Workspace-Id": WORKSPACE_ID } };
  if (body !== null) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch {
    showToast("Can't reach the runtime server. Is `npm start` still running?", { tone: "error" });
    return null;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (allowError && data) return data;
    showToast(`${url.replace("/api/workspace/", "").replace("/api/", "")} failed (${res.status}): ${data?.error || res.statusText || "unknown error"}`, { tone: "error" });
    return null;
  }
  if (data === null) {
    showToast(`${url} returned an unreadable response.`, { tone: "error" });
    return null;
  }
  return data;
}

// ---------------------------------------------------------------- undo / redo (50 steps)

const history = { past: [], future: [], last: null, lastKey: null, lastAt: 0 };
/** One undo step = the executable graph + the whiteboard annotations + the reference-preview flag. */
const snapshot = () => JSON.stringify({ graph: appState.graph, annotations: appState.annotations, usedReference: appState.usedReference, closedBook: appState.closedBook });

function resetHistory() {
  history.past = [];
  history.future = [];
  history.last = snapshot();
  history.lastKey = null;
  updateUndoUi();
}

/** Record the current graph as a new undo step. Rapid edits sharing a `coalesce` key merge into one. */
function recordHistory(coalesce = null) {
  const snap = snapshot();
  if (snap === history.last) return false;
  const now = Date.now();
  const merge = coalesce && coalesce === history.lastKey && now - history.lastAt < 900;
  if (!merge) {
    history.past.push(history.last);
    if (history.past.length > HISTORY_LIMIT) history.past.shift();
  }
  history.future = [];
  history.last = snap;
  history.lastKey = coalesce;
  history.lastAt = now;
  updateUndoUi();
  return true;
}

function updateUndoUi() {
  $("btn-undo").disabled = !history.past.length;
  $("btn-redo").disabled = !history.future.length;
  $("btn-undo").title = history.past.length ? `Undo (⌘Z) · ${history.past.length} step${history.past.length === 1 ? "" : "s"}` : "Nothing to undo";
}

async function timeTravel(dir) {
  const from = dir < 0 ? history.past : history.future;
  const to = dir < 0 ? history.future : history.past;
  if (!from.length) {
    showToast(dir < 0 ? "Nothing to undo." : "Nothing to redo.", { ms: 1400 });
    return;
  }
  to.push(history.last);
  history.last = from.pop();
  history.lastKey = null;
  const snap = JSON.parse(history.last);
  const graphChanged = JSON.stringify(snap.graph) !== JSON.stringify(appState.graph);
  appState.graph = snap.graph;
  appState.usedReference = Boolean(snap.usedReference);
  setClosedBook(Boolean(snap.closedBook));
  appState.diffs = null;
  canvas.clearFailMark();
  clearReplay();
  canvas.clearSpotlight();
  canvas.setGraph(appState.graph, null, snap.annotations);
  appState.annotations = canvas.annotations;
  appState.selected = canvas.selected; // setGraph drops selections that no longer exist
  appState.selCount = canvas.sel.length;
  persistGraph();
  updateUndoUi();
  // Undo/redo may land on a different design than the one that was evaluated: mark it stale.
  appState.staleShown = isEvalStale();
  updateTabBadges();
  renderRightPane();
  if (graphChanged) await syncNow();
  showToast(dir < 0 ? "Undone." : "Redone.", { ms: 1200 });
}

// ---------------------------------------------------------------- persistence + sync

function persistGraph() {
  if (!appState.currentLevel) return;
  drafts.set(GRAPH_KEY + appState.currentLevel.id, appState.graph);
  drafts.set(BOARD_KEY + appState.currentLevel.id, { annotations: appState.annotations, usedReference: appState.usedReference, closedBook: appState.closedBook });
}

function loadSavedBoard(levelId) {
  const b = drafts.get(BOARD_KEY + levelId) || {};
  // Saved drafts are untrusted input: geometry is validated before it can reach the SVG renderer.
  return { annotations: normalizeAnnotations(sanitizeAnnotations(b.annotations)), usedReference: Boolean(b.usedReference), closedBook: Boolean(b.closedBook) };
}

/** True when the graph has structurally changed since the last challenge run. */
function isEvalStale() {
  return Boolean(appState.evaluation) && appState.evalSig !== graphSignature(appState.graph);
}

/** Keep the Mission tab honest the moment a pass/fail result stops describing the current design. */
function refreshEvalStale() {
  const stale = isEvalStale();
  if (stale) canvas.clearFailMark(); // the design changed: the old FAIL marker no longer describes it
  if (stale === appState.staleShown) return;
  appState.staleShown = stale;
  updateTabBadges();
  if (appState.activeTab === "mission") renderMission();
}

function loadSavedGraph(levelId) {
  // A deliberately cleared board is a valid draft too: it reloads empty, not as the baseline.
  // A saved draft is untrusted input: ids, wires and geometry are validated before use.
  const raw = drafts.get(GRAPH_KEY + levelId);
  const g = isSavedGraph(raw) ? sanitizeGraph(raw) : null;
  return isSavedGraph(g) ? g : null;
}

let syncTimer = null;
let syncQueued = null; // a sync that is queued but has not read the graph yet

/**
 * Orders live-state replies (monotonic revision per graph-carrying request) and tracks the
 * workspace generation, which moves on every level load / Reset / Reference / Blank.
 */
const gate = createRevisionGate();

/**
 * Every request that writes the graph to the live workspace (sync, Send, Burst, level load) runs
 * through this one queue, so they reach the runtime strictly in the order they were issued and
 * each one reads `appState.graph` at the moment it is actually dispatched.
 */
const enqueueWs = createSerialQueue();

function scheduleSync(ms = 250) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, ms);
}

/** Drop the debounce timer only (the caller is about to send the graph itself). */
function cancelPendingSync() {
  const had = syncTimer !== null;
  clearTimeout(syncTimer);
  syncTimer = null;
  return had;
}

/**
 * Push the current graph to the runtime. Resolves once a sync that includes every edit made
 * before this call has been answered. Syncs never overlap: a call made while one is queued joins it.
 */
function syncNow() {
  cancelPendingSync();
  if (syncQueued) return syncQueued;
  const run = enqueueWs(async () => {
    syncQueued = null; // edits from here on need a sync of their own
    if (!appState.currentLevel) return;
    const ticket = gate.ticket();
    const res = await api("/api/workspace/sync", "POST", { levelId: appState.currentLevel.id, graph: appState.graph });
    if (res && gate.accept(ticket)) applyLiveState(res.state);
  });
  syncQueued = run;
  return run;
}

function applyLiveState(state, { inspector = "live" } = {}) {
  if (!state) return;
  appState.liveState = state;
  canvas.setLiveState(state);
  updateFaultBadge();
  if (appState.activeTab === "inspector") {
    if (inspector === "full") renderInspector();
    else updateInspectorLive(inspectorCtx());
  } else if (appState.activeTab === "app") {
    liveApp?.onLiveStateUpdate();
  }
}

/**
 * Single entry point for every board mutation: history + draft storage + debounced server sync.
 * `boardOnly` is for whiteboard-only edits (frames, notes, ink) that the runtime never sees;
 * `sync: false` alone skips just the network call (the runtime already has this exact change).
 */
function commitGraph({ coalesce = null, isFix = true, sync = true, boardOnly = false } = {}) {
  const changed = recordHistory(coalesce);
  if (!changed) return;
  persistGraph();
  if (boardOnly) return;
  replayGen++; // the graph changed: a challenge replay still animating no longer describes it
  appState.diffs = null;
  if (isFix) appState.loop.fix = true;
  if (sync) scheduleSync(250);
  refreshEvalStale();
  // Closed book: the "empty whiteboard" hint appears / disappears with the first component.
  if (appState.closedBook && appState.activeTab === "mission" && (appState.graph.nodes.length === 0) !== Boolean(document.querySelector("#pane-mission .blank-hint"))) renderMission();
}

function activeFaultCount() {
  return Object.values(appState.liveState?.nodes || {}).filter((n) => n.fault && (n.fault.crashed || n.fault.partitioned || n.fault.latencyMs > 0 || n.fault.pausedMs > 0)).length;
}

function updateFaultBadge() {
  const n = activeFaultCount();
  const badge = $("fault-badge");
  badge.textContent = String(n);
  badge.classList.toggle("hidden", n === 0);
  $("btn-clear-faults").disabled = n === 0;
  $("btn-clear-faults").classList.toggle("has-faults", n > 0);
}

// ---------------------------------------------------------------- canvas

const canvas = new InteractiveCanvas({
  svgEl: $("canvas-svg"),
  hostEl: $("canvas-wrap"),
  nodeBarEl: $("node-bar"),
  calloutEl: $("callout"),
  onSelect: (sel, all = []) => {
    appState.selected = sel;
    appState.selCount = all.length;
    // A click or drag on the canvas never rips the drawer away from Mission / Trace: the Inspect
    // tab just lights up. Double-click, Locate, "See rows" or the tab itself open the inspector.
    if (appState.activeTab === "inspector") renderInspector();
    else appState.inspectNews = all.length > 0;
    updateTabBadges();
  },
  nodeDefaults: (type, graph) => levelNodeDefaults(appState.currentLevel, type, graph),
  onActivate: (hit) => {
    if (appState.activeTab !== "inspector") switchTab("inspector");
    // Double-clicking a wire means "rename it": land in the label field with its text selected.
    if (hit?.kind === "edge") {
      setTimeout(() => {
        const input = document.getElementById("insp-edge-label");
        input?.focus();
        input?.select();
      }, 0);
    }
  },
  onGraphChange: (graph, reason, annotations) => {
    appState.graph = graph;
    appState.annotations = annotations;
    // "annotate*" = frames / notes / ink only (incl. moving, nudging or duplicating them): the
    // runtime is never synced and the learning loop's Fix step is never ticked for it.
    const boardOnly = String(reason).startsWith("annotate");
    const moveOnly = reason === "move" || reason === "nudge";
    commitGraph({ coalesce: reason === "nudge" || reason === "annotate-nudge" ? `nudge:${canvas.sel.map((x) => x.id).join(",")}` : null, isFix: !moveOnly && !boardOnly, sync: !boardOnly, boardOnly });
    if (reason === "rename" && appState.activeTab === "inspector") renderInspector();
    if (boardOnly && appState.activeTab === "inspector" && !document.activeElement?.closest?.("#pane-inspector")) renderInspector();
    if (reason === "connect") {
      const verdict = canvas.lastConnection;
      if (verdict && !verdict.valid) showToast(`Wired — but check the layering: ${verdict.reason}`, { ms: 4200 });
      else showToast("Wired · double-click the wire to rename its label", { ms: 1800 });
    }
    if (reason === "duplicate") showToast(canvas.sel.length > 1 ? `Duplicated ${canvas.sel.length} items with their wires.` : "Duplicated with its wires.", { ms: 1600 });
    if (!moveOnly && !boardOnly) updateTabBadges();
  },
  onModeChange: (mode, fromId) => {
    document.querySelectorAll("[data-tool]").forEach((b) => {
      const on = b.getAttribute("data-tool") === mode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    const banner = $("connect-banner");
    const src = fromId ? appState.graph.nodes.find((n) => n.id === fromId) : null;
    const hint = {
      connect: src ? `Wiring from “${src.label}” — click the destination (green outline).` : "Arrow: drag from one component to another, or click the source then the destination.",
      hand: "Hand: drag to pan. Tip — hold Space, or scroll with two fingers, from any tool.",
      frame: "Zone frame: drag on the canvas to draw a boundary (VPC, US-East, Read Path).",
      text: "Text note: click where it should go. Tip — double-click empty canvas any time.",
      pen: "Pen: draw to circle a bottleneck or sketch while thinking aloud.",
    }[mode];
    if (hint) {
      $("connect-banner-text").textContent = hint;
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
  },
  onPacketLand: (tone) => sound.pop(tone),
  onViewChange: (zoom) => {
    $("btn-zoom-reset").textContent = `${Math.round(zoom * 100)}%`;
  },
});

// ---------------------------------------------------------------- tabs + HUD

function switchTab(tab) {
  appState.activeTab = tab;
  document.querySelectorAll(".drawer-tab").forEach((b) => {
    const on = b.getAttribute("data-tab") === tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  });
  document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === `pane-${tab}`));
  if (tab === "inspector") appState.inspectNews = false;
  if (tab === "trace") $("tab-badge-trace").classList.remove("is-pulse");
  updateTabBadges();
  renderRightPane();
}

function updateTabBadges() {
  const lvl = appState.currentLevel;
  const total = lvl?.challenges?.length || 0;
  const ev = appState.evaluation;
  const stale = isEvalStale();
  const mb = $("tab-badge-mission");
  mb.textContent = ev && !stale ? `${ev.passedCount}/${total}` : `–/${total}`;
  mb.className = `tab-badge ${!ev || stale || ev.referencePreview ? "" : ev.allPassed ? "is-good" : "is-bad"}`;
  mb.title = stale ? "Edited — re-run challenges" : ev?.referencePreview ? "Reference preview — no stars or XP" : "";

  const ib = $("tab-badge-inspector");
  const sel = appState.selected;
  const selNode = sel?.kind === "node" ? appState.graph.nodes.find((n) => n.id === sel.id) : null;
  const kindLabel = { edge: "WIRE", frame: "ZONE", text: "NOTE", stroke: "INK" };
  ib.textContent = selNode ? NODE_TYPE_MAP.get(selNode.type)?.badge || "•" : sel ? kindLabel[sel.kind] || "" : appState.selCount > 1 ? `×${appState.selCount}` : "";
  ib.classList.toggle("hidden", !sel && appState.selCount < 2);
  ib.classList.toggle("has-news", appState.inspectNews && appState.activeTab !== "inspector");

  const tb = $("tab-badge-trace");
  const tr = appState.lastTrace;
  const pulsing = tb.classList.contains("is-pulse");
  tb.textContent = tr ? String(tr.status) : "";
  tb.className = `tab-badge is-status ${tr ? statusClass(tr.status) : "hidden"} ${pulsing && tr ? "is-pulse" : ""}`;
}

/** Quietly flag a fresh trace on the Trace tab without switching to it. */
function pulseTraceBadge() {
  const tb = $("tab-badge-trace");
  tb.classList.remove("is-pulse");
  void tb.offsetWidth;
  tb.classList.add("is-pulse");
}

const starsHtml = (n) => `${"★".repeat(n)}<span class="stars-off">${"★".repeat(3 - n)}</span>`;

function updateHud() {
  const lvl = appState.currentLevel;
  if (lvl) {
    $("hud-level-code").textContent = lvl.code;
    $("hud-level-title").textContent = lvl.title;
    $("hud-level-stars").innerHTML = starsHtml(appState.progress[lvl.id]?.stars || 0);
    $("btn-load-solution").disabled = !lvl.solutionGraph;
  }
  const m = computeMastery(appState.levels, appState.progress);
  $("hud-rank").textContent = m.rank;
  $("hud-rank-bar").style.width = `${Math.round(m.tierProgress * 100)}%`;
  $("hud-xp-val").textContent = `${m.totalXp.toLocaleString()} XP`;
  $("hud-stars-total").textContent = `${m.stars}/${m.maxStars} ★`;
  $("hud-mastery").title = m.nextRank ? `${m.rank} — ${m.toNext} XP to ${m.nextRank}. Open the Pattern Map.` : `${m.rank} — every pattern mastered.`;
  $("hud-mastery").dataset.tier = String(m.tier);
  updateTabBadges();
}

// ---------------------------------------------------------------- request dock + presets

function updateSendEnabled(valid = validateDraft(appState.reqDraft).valid) {
  document.querySelectorAll("[data-send-btn]").forEach((b) => {
    b.disabled = !valid || appState.busy;
  });
  $("live-dock").classList.toggle("has-error", !valid);
  $("live-dock").title = valid ? "" : "Fix the request JSON in the Trace tab before sending.";
}

function applyPreset(preset, idx = 0) {
  appState.activePresetIdx = idx;
  appState.reqDraft = {
    method: preset.method || "POST",
    // Query params live in the editable Path itself — there is no hidden query state to leak.
    path: foldQueryIntoPath(preset.path || "/v1/items", preset.query),
    headersText: JSON.stringify(preset.headers || {}),
    bodyText: JSON.stringify(preset.body || {}, null, 2),
  };
  renderQuickPresets();
  updateSendEnabled();
  if (appState.activeTab === "trace") renderTrace();
}

function renderQuickPresets() {
  const wrap = $("quick-presets");
  const presets = appState.currentLevel?.sampleRequests || [];
  wrap.innerHTML = presets
    .map((p, i) => {
      const label = String(p.label || p.path).replace(new RegExp(`^${p.method}\\s+`), "");
      return `<button type="button" class="preset-chip ${i === appState.activePresetIdx ? "active" : ""}" data-preset-idx="${i}" title="${esc(p.method)} ${esc(p.path)}"><span class="method-tag m-${esc(p.method)}">${esc(p.method)}</span>${esc(label)}</button>`;
    })
    .join("");
  wrap.querySelectorAll("[data-preset-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-preset-idx"));
      applyPreset(presets[idx], idx);
    });
  });
}

// ---------------------------------------------------------------- pane renderers

function getDiffs() {
  if (!appState.diffs) appState.diffs = diffAgainstReference(appState.graph, appState.currentLevel?.solutionGraph);
  return appState.diffs;
}

function renderMission() {
  if (!appState.currentLevel) return;
  const stale = isEvalStale();
  const evaluation = stale ? null : appState.evaluation;
  renderMissionPane({
    container: $("pane-mission"),
    level: appState.currentLevel,
    evaluation,
    staleNote: stale ? { passedCount: appState.evaluation.passedCount, totalCount: appState.evaluation.totalCount } : null,
    loop: appState.loop,
    reveals: appState.reveals,
    progress: appState.progress,
    mastery: computeMastery(appState.levels, appState.progress),
    diffs: evaluation && !evaluation.allPassed ? getDiffs() : [],
    referencePreview: appState.usedReference && Boolean(appState.currentLevel.solutionGraph),
    closedBook: appState.closedBook
      ? { contract: levelContract(appState.currentLevel), contractOpen: appState.contractOpen, drill, empty: appState.graph.nodes.length === 0 }
      : null,
    onDrill: drillAction,
    onToggleContract: (open) => (appState.contractOpen = open),
    onResetLevel: () => loadLevel(appState.currentLevel.id, "starter"),
    onLoopStep: (step) => {
      if (step === "send") fireLiveRequest();
      else if (step === "run") runChallenges();
      else if (step === "break") {
        const victim = appState.graph.nodes.find((n) => n.type === "worker") || appState.graph.nodes.find((n) => n.type !== "client");
        if (victim) {
          canvas.setSelected({ kind: "node", id: victim.id });
          switchTab("inspector");
          flashEl("#insp-chaos");
          showToast(`Chaos bar ready — crash ${victim.label}, then Send again`, { ms: 3200 });
        }
      } else {
        switchTab("inspector");
        showToast("Select a component to change its settings, or drag from a port to wire it", { ms: 3200 });
      }
    },
    onWatchFail: watchFail,
    onReveal: (chId, lvl) => {
      appState.reveals[chId] = Math.max(appState.reveals[chId] || 1, lvl);
      const pane = $("pane-mission");
      const top = pane.scrollTop;
      renderMission();
      pane.scrollTop = top;
    },
    onLocate: locateDiff,
    onNextLevel: (id) => loadLevel(id),
    onOpenMap: openLevelsModal,
  });
}

function inspectorCtx() {
  return {
    container: $("pane-inspector"),
    graph: appState.graph,
    annotations: appState.annotations,
    liveState: appState.liveState,
    selected: appState.selected,
    selectionCount: appState.selCount,
    // Live fault lookup: handlers must never act on the fault snapshot captured at render time.
    getFault: (nodeId) => appState.liveState?.nodes?.[nodeId]?.fault || null,
    levelSchema: (() => {
      const sel = appState.selected?.kind === "node" ? appState.graph.nodes.find((n) => n.id === appState.selected.id) : null;
      return sel ? levelSchemaFor(appState.currentLevel, sel.type) : null;
    })(),
    onInkColor: (name) => (canvas.penColor = name),
    onMutateAnnotation: ({ coalesce = null, rerender = false } = {}) => {
      canvas.render();
      commitGraph({ coalesce, isFix: false, sync: false, boardOnly: true });
      if (rerender) renderInspector();
    },
    onMutateGraph: (kind, { coalesce = null } = {}) => {
      if (kind === "edit" || kind === "structure") canvas.render();
      commitGraph({ coalesce });
      if (kind === "structure") renderInspector();
    },
    onSetFault: setFault,
    onProbe: runProbe,
    getGeneration: () => gate.generation,
    onApplySchema: async (nodeId, schemaSql, seedSql = undefined) => {
      if (!appState.graph.nodes.some((n) => n.id === nodeId)) return;
      const gen = gate.generation;
      // The node may have been dropped a moment ago: make sure the runtime knows it before applying.
      // Edits to other nodes that are still debouncing stay queued — nothing is cancelled here.
      await syncNow();
      if (gen !== gate.generation) return;
      const res = await api("/api/workspace/schema", "POST", seedSql === undefined ? { nodeId, schemaSql } : { nodeId, schemaSql, seedSql }, { allowError: true });
      if (!res || gen !== gate.generation) return; // another level / reset happened meanwhile
      if (res.ok !== true) {
        // The DDL failed: the node keeps its previous, working schema (nothing is committed to the
        // graph or the draft) and the learner's SQL stays in the editor next to the error.
        if (res.state) applyLiveState(res.state);
        showToast(`SQL error: ${res.error || "the schema was rejected"} · the previous schema is still live.`, { tone: "error" });
        scheduleSync(0); // re-assert the working schema in case the runtime kept the failed one
        return;
      }
      // Look the node up again: an undo / redo during the request swaps the graph objects.
      const node = appState.graph.nodes.find((n) => n.id === nodeId);
      if (node) {
        if (!node.config) node.config = {};
        node.config.schemaSql = schemaSql;
        if (seedSql !== undefined) node.config.seedSql = seedSql;
        commitGraph({ sync: false }); // the schema call above already updated the runtime's copy
      }
      applyLiveState(res.state, { inspector: "full" });
      showToast(`Schema applied · ${res.tables.length} live table${res.tables.length === 1 ? "" : "s"}.`);
    },
    onRunSql: async (nodeId, sql) => {
      const gen = gate.generation;
      const res = await api("/api/workspace/query", "POST", { nodeId, sql }, { allowError: true });
      if (gen !== gate.generation) return null; // the reply belongs to a board that is gone
      if (res?.state) applyLiveState(res.state); // refreshes Live Tables in place; console output stays
      return res;
    },
    onSelectNode: (id) => {
      canvas.setSelected({ kind: "node", id });
      canvas.focusNode(id);
    },
    onDeleteSelected: () => canvas.deleteSelected(),
  };
}

function renderInspector() {
  renderInspectorPane(inspectorCtx());
}

function renderTrace() {
  const container = $("pane-trace");
  const keepScroll = container.querySelector("#waterfall")?.scrollTop || 0;
  renderTracePane({
    container,
    reqDraft: appState.reqDraft,
    workspaceId: WORKSPACE_ID,
    lastTrace: appState.lastTrace,
    burst: appState.burst,
    graph: appState.graph,
    activeHop: appState.activeHop,
    editorOpen: appState.editorOpen,
    onUpdateDraft: (patch) => {
      Object.assign(appState.reqDraft, patch);
      const v = refreshDraftUi(container, appState.reqDraft, WORKSPACE_ID);
      updateSendEnabled(v.valid);
    },
    onToggleEditor: () => {
      appState.editorOpen = !appState.editorOpen;
      renderTrace();
    },
    onSend: fireLiveRequest,
    onBurst: fireBurstRequest,
    onSelectHop: selectHop,
    onReplay: () => {
      replayGen++;
      canvas.clearSpotlight();
      appState.activeHop = -1;
      setActiveHop(container, -1);
      // A replay never counts as traffic; a challenge trace stays labelled as an isolated run.
      canvas.animateTrace(appState.lastTrace, { replay: Boolean(appState.replay) });
    },
    onReplayBurst: () => {
      replayGen++;
      canvas.clearSpotlight();
      if (appState.burst) canvas.playTraces(appState.burst.traces);
    },
    onPickBurst: (i) => {
      if (!appState.burst) return;
      replayGen++;
      appState.burst.idx = i;
      appState.lastTrace = appState.burst.traces[i];
      appState.activeHop = -1;
      canvas.clearSpotlight();
      updateTabBadges();
      renderTrace();
      canvas.animateTrace(appState.lastTrace);
    },
    onSeeRows: (nodeId) => {
      canvas.setSelected({ kind: "node", id: nodeId });
      canvas.focusNode(nodeId);
      setInspectorTab("data");
      switchTab("inspector");
      flashEl("#insp-tables");
    },
    onCopyCurl: copyCurl,
  });
  const wf = container.querySelector("#waterfall");
  if (wf && keepScroll) wf.scrollTop = keepScroll;
}

let liveApp = null;

function ensureLiveApp() {
  if (!liveApp && $("pane-app")) {
    liveApp = createLiveAppController({
      container: $("pane-app"),
      getWorkspaceId: () => WORKSPACE_ID,
      getLevelId: () => appState.currentLevel?.id || "sandbox",
      getLiveState: () => appState.liveState,
      onSyncNeeded: async () => {
        if (syncTimer) await syncNow();
      },
    });
  }
  return liveApp;
}

function renderRightPane() {
  if (appState.activeTab === "mission") renderMission();
  else if (appState.activeTab === "inspector") renderInspector();
  else if (appState.activeTab === "app") ensureLiveApp()?.render({ force: true });
  else renderTrace();
}

function flashEl(selector) {
  requestAnimationFrame(() => {
    const el = document.querySelector(selector);
    if (!el) return;
    el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    el.classList.remove("is-flash");
    void el.offsetWidth;
    el.classList.add("is-flash");
    setTimeout(() => el.classList.remove("is-flash"), 1800);
  });
}

async function copyCurl() {
  // Pinned to this tab's workspace, so the terminal request lands on the canvas it was copied from.
  const text = buildCurl(appState.reqDraft, location.origin, WORKSPACE_ID);
  try {
    await navigator.clipboard.writeText(text);
    showToast("cURL copied · it targets this tab's canvas", { ms: 1800 });
  } catch {
    appState.editorOpen = true;
    if (appState.activeTab === "trace") renderTrace();
    showToast("Clipboard is blocked here — the command is shown in the request editor.", { tone: "error" });
  }
}

// ---------------------------------------------------------------- trace stepping + spotlight

const toneOf = (status) => (status === "error" || status === "dropped" ? "error" : status === "warn" ? "warn" : status === "cached" ? "cached" : "ok");
const plain = (s) => String(s || "").replace(/`/g, "");

function selectHop(idx) {
  const tr = appState.lastTrace;
  if (!tr?.hops?.length) return;
  const i = Math.max(0, Math.min(tr.hops.length - 1, idx));
  replayGen++; // stepping hops takes over the spotlight from any replay still in flight
  appState.activeHop = i;
  appState.kbdFocus = "drawer";
  const hop = tr.hops[i];
  setActiveHop($("pane-trace"), i);
  canvas.clearFx();
  const tone = toneOf(hop.status);
  canvas.setSpotlight({
    nodeId: hop.toId || hop.fromId,
    edgeId: hop.edgeId,
    tone, // "error" gives a failed hop the full treatment: red dashed wire, dimmed peers, red tint
    title: `Hop ${i + 1}/${tr.hops.length} · ${hop.action}`,
    text: `${plain(hop.detail) || hop.protocol} · ${hop.latencyMs}ms`,
  });
}

function failingHop(trace) {
  const hops = trace?.hops || [];
  return [...hops].reverse().find((h) => h.status === "error" || h.status === "dropped") || [...hops].reverse().find((h) => h.status === "warn") || hops[hops.length - 1] || null;
}

// ---- Challenge Replay mode: the trace came from the evaluator's isolated sandbox, not the live workspace.

function setReplay(title) {
  appState.replay = { title };
  $("replay-banner-title").textContent = title;
  $("replay-banner").classList.remove("hidden");
}

/**
 * Monotonic replay token. It moves on every graph edit, replay dismiss, live Send / Burst / curl,
 * hop selection and level load; an animation that awaited across a change must not paint its
 * spotlight or callout afterwards.
 */
let replayGen = 0;

function clearReplay() {
  replayGen++;
  if (!appState.replay) return;
  appState.replay = null;
  $("replay-banner").classList.add("hidden");
  canvas.clearReplay();
}

const challengeName = (result) => String(result?.title || "Challenge").replace(/^\d+\.\s*/, "");

/** Replay a failed challenge on the canvas, then pin a red spotlight + callout on the failing hop. */
async function watchFail(result) {
  if (!result?.trace) return;
  appState.lastTrace = result.trace;
  appState.burst = null;
  appState.activeHop = -1;
  setReplay(challengeName(result));
  updateTabBadges();
  canvas.clearSpotlight();
  const hop = failingHop(result.trace);
  const nodeId = hop && appState.graph.nodes.some((n) => n.id === hop.toId) ? hop.toId : hop?.fromId;
  const onCanvas = Boolean(nodeId) && appState.graph.nodes.some((n) => n.id === nodeId);
  // The failing component keeps a red rim + FAIL pill after the replay ends, until an edit or re-run.
  canvas.setFailMark(onCanvas ? nodeId : null);
  if (nodeId) canvas.focusNode(nodeId);
  const token = ++replayGen;
  await canvas.animateTrace(result.trace, { replay: true });
  // Anything that moved on while the comet flew (an edit, a live Send, a hop click, a dismiss)
  // owns the canvas now: abort without redrawing the stale spotlight / callout.
  if (token !== replayGen || appState.lastTrace !== result.trace) return;
  if (onCanvas && appState.graph.nodes.some((n) => n.id === nodeId)) {
    // The Mission card already carries the failure summary: the callout explains the hop itself.
    canvas.setSpotlight({ nodeId, edgeId: hop.edgeId, tone: "error", title: `Fails here · ${challengeName(result)}`, text: `${hop.action}${hop.detail ? ` — ${plain(hop.detail)}` : ""}` });
  }
}

function locateDiff(d) {
  if (!d?.locateId) return;
  canvas.setSelected({ kind: "node", id: d.locateId });
  canvas.focusNode(d.locateId);
  canvas.setSpotlight({ nodeId: d.locateId, tone: "info", title: d.title, text: plain(d.text) });
  setInspectorTab(d.kind === "schema" ? "data" : "config");
  if (appState.activeTab !== "inspector") switchTab("inspector");
  else renderInspector();
  if (d.kind === "config") flashEl(`[data-cfg-row="${CSS.escape(d.keys[0])}"]`);
  else if (d.kind === "schema") flashEl("#insp-schema-sql");
  else if (d.kind === "missing_node") flashEl(`[data-add-node="${CSS.escape(d.nodeType)}"]`);
}

// ---------------------------------------------------------------- live requests

function setBusy(on) {
  appState.busy = on;
  updateSendEnabled();
  $("btn-run-challenges").disabled = on;
}

function draftPayload() {
  const v = validateDraft(appState.reqDraft);
  if (!v.valid) {
    appState.editorOpen = true;
    switchTab("trace");
    showToast(v.firstError, { tone: "error" });
    return null;
  }
  const { path, query } = splitPathQuery(appState.reqDraft.path);
  return { method: appState.reqDraft.method, path, headers: v.headers, body: v.body, query };
}

/**
 * Common tail of every live request (Send, Burst, terminal curl).
 * `quiet` = never move the drawer (traffic the learner did not start from this window).
 */
function afterTraffic({ quiet = false, traces = [] } = {}) {
  appState.activeHop = -1;
  appState.loop.send = true;
  clearReplay();
  canvas.clearSpotlight();
  // Request counters come from the accepted traces themselves, right now — never from animation
  // frames, which a rapid second Send or a hop click cancels.
  canvas.recordLiveHits(traces);
  // A passing live request through the component a challenge marked FAIL retires that stale pill.
  canvas.clearFailMarkIfPassed(traces);
  updateTabBadges();
  const typingInTrace = Boolean(document.activeElement?.closest?.("#pane-trace"));
  if (!quiet) appState.editorOpen = false;
  if (appState.activeTab === "trace") {
    if (!(quiet && typingInTrace)) renderTrace();
    return;
  }
  // Inspect and App stay put (the learner is watching live rows or driving the mini-app):
  // Trace is rendered silently behind it and its tab badge pulses.
  if (appState.activeTab === "inspector" || appState.activeTab === "app" || quiet) {
    renderTrace();
    pulseTraceBadge();
  } else switchTab("trace");
}

/**
 * Send one graph-carrying request to the live workspace, in order with every sync. The request
 * carries the graph itself, so a debouncing sync is folded into it.
 */
async function sendToWorkspace(url, payload) {
  cancelPendingSync();
  return enqueueWs(async () => {
    const ticket = gate.ticket();
    const res = await api(url, "POST", { ...payload, graph: appState.graph });
    return { res, ticket };
  });
}

async function fireLiveRequest() {
  if (appState.busy) return;
  const req = draftPayload();
  if (!req) return;
  setBusy(true);
  let out;
  try {
    out = await sendToWorkspace("/api/workspace/request", req);
  } finally {
    setBusy(false);
  }
  const { res, ticket } = out;
  if (!res?.trace || !gate.isCurrent(ticket)) return;
  appState.lastTrace = res.trace;
  appState.burst = null;
  if (gate.accept(ticket)) applyLiveState(res.state);
  afterTraffic({ traces: [res.trace] });
  canvas.animateTrace(res.trace, { live: true });
  showToast(`HTTP ${res.trace.status} · ${res.trace.hops.length} hops · ${res.trace.totalLatencyMs}ms`, { tone: res.trace.status >= 500 ? "error" : "info" });
}

async function fireBurstRequest() {
  if (appState.busy) return;
  const req = draftPayload();
  if (!req) return;
  setBusy(true);
  let out;
  try {
    out = await sendToWorkspace("/api/workspace/burst", {
      ...req,
      count: 6,
      varyOwner: true,
      varyJobId: true,
      flashSale: appState.currentLevel?.id === "18-contention-reservations",
    });
  } finally {
    setBusy(false);
  }
  const { res, ticket } = out;
  if (!res?.traces?.length || !gate.isCurrent(ticket)) return;
  const ok = res.traces.filter((t) => t.status < 300).length;
  appState.burst = { traces: res.traces, idx: res.traces.length - 1 };
  appState.lastTrace = res.traces[res.traces.length - 1];
  if (gate.accept(ticket)) applyLiveState(res.state);
  afterTraffic({ traces: res.traces });
  canvas.playTraces(res.traces, { live: true });
  showToast(`Burst ×${res.traces.length}: ${ok} succeeded · ${res.traces.length - ok} rejected or failed`, { ms: 3200 });
}

async function setFault(nodeId, patch, { rerender = true } = {}) {
  const gen = gate.generation;
  const res = await api("/api/workspace/fault", "POST", { nodeId, patch });
  if (!res || gen !== gate.generation) return;
  applyLiveState(res.state, { inspector: rerender ? "full" : "live" });
  if (activeFaultCount()) appState.loop.break = true;
  const node = appState.graph.nodes.find((n) => n.id === nodeId);
  const f = res.state?.nodes?.[nodeId]?.fault || {};
  const key = Object.keys(patch)[0];
  const msg =
    key === "crashed" ? (f.crashed ? "crashed" : "revived") : key === "latencyMs" ? (f.latencyMs ? `slowed by +${f.latencyMs}ms` : "back to full speed") : key === "pausedMs" ? (f.pausedMs ? "frozen in a GC pause" : "unpaused") : f.partitioned ? "partitioned from its peers" : "reconnected";
  showToast(`${node?.label || "Node"} ${msg}${activeFaultCount() ? " · press S to send a request" : ""}`, { ms: 2200 });
}

/** 1-click micro-probe: run one real action against one component and show what it did. */
async function runProbe(nodeId, action) {
  // A reply that lands after a level switch / reset must never touch the board that replaced it.
  const gen = gate.generation;
  const levelId = appState.currentLevel?.id;
  const stale = () => gen !== gate.generation || appState.currentLevel?.id !== levelId;
  await syncNow(); // a component dropped a moment ago must exist in the runtime first
  if (stale()) return;
  const res = await api("/api/workspace/probe", "POST", { nodeId, action }, { allowError: true });
  if (!res || stale()) return;
  if (!res.ok) return showToast(res.error || "Probe failed.", { tone: "error" });
  applyLiveState(res.state);
  const node = appState.graph.nodes.find((n) => n.id === nodeId);
  if (!node) return; // deleted while the probe was in flight
  canvas.pulseNode(nodeId, res.badge.tone);
  canvas.spawnBadge(nodeId, res.badge.text, res.badge.tone);
  sound.pop(res.badge.tone);
  showToast(`${node?.label || "Node"} · ${res.detail}`, { ms: 2800 });
}

// ---------------------------------------------------------------- Backpack (pattern stamps)

const backpackOpen = () => !$("backpack-pop").classList.contains("hidden");

function setBackpack(open) {
  const pop = $("backpack-pop");
  pop.classList.toggle("hidden", !open);
  $("btn-backpack").setAttribute("aria-expanded", open ? "true" : "false");
  $("btn-backpack").classList.toggle("active", open);
  if (!open) return;
  renderBackpack({
    container: pop,
    level: appState.currentLevel,
    progress: appState.progress,
    onStamp: (stamp) => {
      setBackpack(false);
      const dropped = canvas.stampPattern(resolveStamp(stamp, appState.levels));
      if (!dropped) return;
      requestAnimationFrame(() => canvas.fitToView()); // the stamp lands below the diagram: bring it into view
      showToast(`Stamped ${stamp.code} · ${stamp.title} · ${dropped.nodes.length} pre-wired components · ⌘Z to undo`, { ms: 3200, tone: "good" });
    },
    onLocked: (stamp) => showToast(`${stampLockHint(stamp)}.`, { ms: 3200 }),
  });
  // Sits beside the rail, its bottom edge level with the Backpack button (clamped to the stage).
  const wrap = $("canvas-wrap").getBoundingClientRect();
  const btn = $("btn-backpack").getBoundingClientRect();
  const top = Math.max(12, Math.min(wrap.height - pop.offsetHeight - 12, btn.bottom - wrap.top - pop.offsetHeight + 6));
  pop.style.top = `${Math.round(top)}px`;
  pop.querySelector("[data-stamp]")?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- challenges + progression

async function runChallenges() {
  if (appState.busy || !appState.currentLevel) return;
  const level = appState.currentLevel;
  // Everything the verdict depends on is captured NOW: by the time the report lands the learner
  // may have edited the board, undone a Reference load or switched level.
  const flight = { gen: gate.generation, levelId: level.id, sig: graphSignature(appState.graph), usedReference: appState.usedReference };
  setBusy(true);
  // A debouncing live sync is deliberately left alone: the evaluator runs in its own sandbox, and
  // the live workspace still needs the latest graph.
  canvas.clearFailMark();
  const btn = $("btn-run-challenges");
  btn.classList.add("is-running");
  let report;
  try {
    report = await api("/api/workspace/evaluate", "POST", { levelId: flight.levelId, graph: appState.graph });
  } finally {
    btn.classList.remove("is-running");
    setBusy(false);
  }
  if (!report?.results) return;

  const verdict = classifyEvalResponse(flight, { gen: gate.generation, levelId: appState.currentLevel?.id, sig: graphSignature(appState.graph) });
  if (verdict === "discard") return; // a different level / a reset board: this report describes neither
  const stale = verdict === "stale"; // same board, edited mid-flight: scored, but shown as out of date

  const wasAllPassed = Boolean(appState.evaluation?.allPassed) && !appState.evaluation?.referencePreview;
  const beforeTier = computeMastery(appState.levels, appState.progress).tier;
  const prev = appState.progress[flight.levelId] || { stars: 0, xp: 0 };
  // A run on the loaded Reference design is a preview: it verifies, but never grants stars / XP /
  // rank. Decided strictly from the flag captured at dispatch, never the current board.
  const rewards = evalRewards({ report, prev, usedReference: flight.usedReference, hasSolution: Boolean(level.solutionGraph), xpReward: level.xpReward });
  const { preview, xpDelta } = rewards;
  report.referencePreview = preview;
  report.xpDelta = xpDelta;
  report.xpLabel = rewards.xpLabel;

  appState.evaluation = report;
  appState.evalSig = flight.sig; // the graph that was actually evaluated
  appState.staleShown = stale;
  appState.loop.run = true;
  appState.diffs = null;

  if (rewards.progress) {
    appState.progress[flight.levelId] = rewards.progress;
    store.set(PROGRESS_KEY, appState.progress);
  }
  const after = computeMastery(appState.levels, appState.progress);
  updateHud();
  canvas.clearSpotlight();
  clearReplay();
  switchTab("mission");

  if (stale) {
    // The canvas no longer shows the evaluated design: no replay, no FAIL marker, no confetti.
    const promo = after.tier > beforeTier ? ` Promoted to ${after.rank}!` : "";
    showToast(`${xpDelta > 0 ? `+${xpDelta} XP · ` : ""}The board changed while the challenges ran — re-run to score this design.${promo}`, { ms: 3800, tone: xpDelta > 0 ? "good" : "info" });
    return;
  }

  if (report.allPassed) {
    const last = report.results[report.results.length - 1];
    if (last?.trace) {
      appState.lastTrace = last.trace;
      appState.burst = null;
      setReplay(challengeName(last));
      updateTabBadges();
      canvas.animateTrace(last.trace, { replay: true });
    }
    // A preview run speaks through ONE surface: the Reference Preview card in Mission (with Reset).
    if (preview) hideToast();
    else {
      if (!wasAllPassed) {
        launchConfetti();
        sound.chord();
      }
      const promo = after.tier > beforeTier ? ` Promoted to ${after.rank}!` : "";
      showToast(`★★★ All ${report.totalCount} challenges passed · ${report.xpLabel}.${promo}`, { ms: 3800, tone: "good" });
    }
  } else {
    const firstFail = report.results.find((r) => !r.passed);
    if (firstFail?.trace) watchFail(firstFail);
    // Toasts are for rewards and level changes. The failure itself lives in ONE place: the
    // "Next up" card in Mission (plus the red marker on the canvas) — never repeated here.
    const promo = after.tier > beforeTier ? ` Promoted to ${after.rank}!` : "";
    if (xpDelta > 0) showToast(`+${xpDelta} XP · ${report.passedCount}/${report.totalCount} challenges passed.${promo}`, { ms: 3200, tone: "good" });
    else hideToast();
    // Failure-first: land on the score + "Next up" card, never mid-sentence inside a hint ladder.
    requestAnimationFrame(() => {
      const pane = $("pane-mission");
      const anchor = pane.querySelector("#score-bar") || pane.querySelector("#next-up-card");
      if (anchor) pane.scrollTop = Math.max(0, anchor.offsetTop - 10);
    });
  }
}

function launchConfetti() {
  const cv = $("confetti");
  if (!cv || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const rect = cv.parentElement.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  cv.width = rect.width * dpr;
  cv.height = rect.height * dpr;
  cv.classList.add("is-on");
  const g = cv.getContext("2d");
  g.scale(dpr, dpr);
  const colors = ["#e0a458", "#5fbf8f", "#6aa9e9", "#e8705f", "#b79cf0", "#f2e8d5"];
  const parts = Array.from({ length: 120 }, (_, i) => {
    const side = i % 2 ? 1 : -1;
    return {
      x: rect.width / 2 + side * 40,
      y: rect.height * 0.42,
      vx: side * (1.5 + Math.random() * 6.5) + (Math.random() - 0.5) * 2,
      vy: -(5 + Math.random() * 9),
      w: 5 + Math.random() * 5,
      h: 3 + Math.random() * 4,
      rot: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 0.4,
      c: colors[i % colors.length],
    };
  });
  const start = performance.now();
  const DURATION = 2100;
  const tick = (now) => {
    const t = now - start;
    g.clearRect(0, 0, rect.width, rect.height);
    for (const p of parts) {
      p.vy += 0.26;
      p.vx *= 0.992;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vr;
      g.save();
      g.globalAlpha = Math.max(0, 1 - Math.max(0, t - DURATION * 0.6) / (DURATION * 0.4));
      g.translate(p.x, p.y);
      g.rotate(p.rot);
      g.fillStyle = p.c;
      g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      g.restore();
    }
    if (t < DURATION) requestAnimationFrame(tick);
    else {
      g.clearRect(0, 0, rect.width, rect.height);
      cv.classList.remove("is-on");
    }
  };
  requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- level loading

/**
 * variant: "auto" (restore the learner's saved canvas for that level, else the baseline),
 *          "starter" (Reset), "solution" (Reference) or "blank" (Closed-Book: an empty whiteboard).
 *          Reset / Reference / Blank on the current level are ordinary undoable steps, so none of
 *          them ever destroys the learner's work.
 */
async function loadLevel(levelId, variant = "auto") {
  // Queued behind any sync / Send still in flight, so the runtime never sees them out of order.
  return enqueueWs(() => loadLevelNow(levelId, variant));
}

async function loadLevelNow(levelId, variant) {
  const switching = appState.currentLevel?.id !== levelId;
  const body = { levelId, variant: variant === "solution" ? "solution" : "starter" };
  const saved = variant === "auto" ? loadSavedGraph(levelId) : null;
  if (saved) body.graph = saved;
  if (variant === "blank") body.graph = blankGraph();
  const res = await api("/api/workspace/load", "POST", body);
  if (!res?.level) return false;
  cancelPendingSync(); // a debounced sync of the board being replaced is moot
  gate.bumpGeneration(); // replies still in flight (probe, schema, SQL, challenges) belong to the old board

  const board = saved ? loadSavedBoard(levelId) : { annotations: emptyAnnotations(), usedReference: false, closedBook: false };
  appState.currentLevel = res.level;
  appState.graph = res.graph;
  appState.usedReference = variant === "solution" ? true : variant === "auto" ? board.usedReference : false;
  setClosedBook(variant === "blank" ? true : variant === "auto" ? board.closedBook : false, { resetTimer: variant === "blank" || switching });
  canvas.clearFailMark();
  appState.liveState = res.state;
  appState.selected = null;
  appState.selCount = 0;
  appState.inspectNews = false;
  appState.evaluation = null;
  appState.evalSig = null;
  appState.staleShown = false;
  clearReplay();
  resetInspectorMemo(); // rows from the previous level / run must not show up as "new" here
  appState.lastTrace = null;
  appState.burst = null;
  appState.activeHop = -1;
  appState.editorOpen = false;
  appState.diffs = null;
  canvas.clearFx();
  canvas.resetHitCounts(); // request counters only ever reflect live Send / Burst / curl traffic
  canvas.clearSpotlight();
  canvas.setMode("select");
  canvas.setSelected(null, { silent: true });
  canvas.setGraph(res.graph, res.state, board.annotations);
  appState.annotations = canvas.annotations;
  requestAnimationFrame(() => canvas.fitToView());

  // Every load (level switch, Reset, Reference, Blank) starts clean: no loop ticks and no revealed
  // hints carried over from the previous run. The fail marker was cleared above.
  appState.loop = {};
  appState.reveals = {};
  if (switching) {
    resetHistory();
    store.set(LAST_LEVEL_KEY, levelId);
    const firstPreset = res.level.sampleRequests?.[0];
    if (firstPreset) applyPreset(firstPreset, 0);
    else renderQuickPresets();
  } else {
    recordHistory();
  }
  persistGraph();
  updateFaultBadge();
  updateHud();
  switchTab("mission");
  setBackpack(false);
  if (variant === "blank" || switching) {
    // The drill timer, prompt and contract sit at the very top of the Mission drawer.
    const pane = $("pane-mission");
    pane.scrollTop = 0;
    requestAnimationFrame(() => (pane.scrollTop = 0));
  }
  showToast(
    variant === "solution"
      ? `${res.level.code} · Reference Preview · ⌘Z returns to your design`
      : variant === "starter"
      ? `${res.level.code} reset to the naive baseline · ⌘Z brings your design back`
      : variant === "blank"
      ? `${res.level.code} · Closed book · start the 15:00 timer when ready · ⌘Z brings your design back`
      : saved
      ? `${res.level.code} · restored your saved canvas · Reset returns to the baseline`
      : `${res.level.code} · ${res.level.title}`,
    { ms: variant === "blank" ? 4200 : 3000 }
  );
  return true;
}

// ---------------------------------------------------------------- component rail

function buildRail() {
  const wrap = $("node-palette");
  wrap.innerHTML = NODE_CATALOG.map(
    (item) => `<button type="button" class="rail-btn type-${item.type}" data-add-node="${item.type}" draggable="true" title="${esc(item.label)} — click to add, or drag onto the canvas">
        <span class="type-tile type-${item.type}">${icon(item.type, 17)}</span><span class="rail-label">${esc(item.short)}</span></button>`
  ).join("");
  const added = (node) => {
    if (!node) return;
    const aware = canvas.lastAddLevelAware; // e.g. "B01 schema loaded (jobs, dlq_jobs)" / "role set to search_shard"
    showToast(`Added ${NODE_TYPE_MAP.get(node.type).label}${aware ? ` · ${aware}` : ""} — drag from a port dot to wire it`, { ms: aware ? 3200 : 2400 });
  };
  wrap.querySelectorAll("[data-add-node]").forEach((btn) => {
    const type = btn.getAttribute("data-add-node");
    btn.addEventListener("click", () => added(canvas.addNode(type)));
    btn.addEventListener("dragstart", (ev) => {
      ev.dataTransfer.setData("application/x-sd-node", type);
      ev.dataTransfer.setData("text/plain", type);
      ev.dataTransfer.effectAllowed = "copy";
      $("canvas-wrap").classList.add("is-drop-target");
    });
    btn.addEventListener("dragend", () => $("canvas-wrap").classList.remove("is-drop-target"));
  });
  const stage = $("canvas-wrap");
  stage.addEventListener("dragover", (ev) => {
    if ([...ev.dataTransfer.types].includes("application/x-sd-node")) {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "copy";
    }
  });
  stage.addEventListener("drop", (ev) => {
    const type = ev.dataTransfer.getData("application/x-sd-node");
    stage.classList.remove("is-drop-target");
    if (!NODE_TYPE_MAP.has(type)) return;
    ev.preventDefault();
    added(canvas.addNode(type, canvas.clientToWorld(ev.clientX, ev.clientY)));
  });
}

// ---------------------------------------------------------------- modals

/** `Systems Grandmaster` -> `Grandmaster`: rank pips stay on one line; the full name is in the tooltip. */
const rankShort = (name) => String(name).split(" ").pop();

function openLevelsModal() {
  const m = computeMastery(appState.levels, appState.progress);
  $("rank-panel").innerHTML = `
    <div class="rank-now"><span class="rank-ico">${icon("trophy", 22)}</span>
      <div><span class="kicker">Architect rank · tier ${m.tier + 1} of ${RANKS.length}</span><strong>${esc(m.rank)}</strong></div></div>
    <div class="rank-track">
      <ol class="rank-pips">${RANKS.map((r, i) => `<li class="${i < m.tier ? "is-done" : i === m.tier ? "is-now" : ""}" title="${esc(r)}"><span></span><em>${esc(rankShort(r))}</em></li>`).join("")}</ol>
      <div class="rank-meta"><span><strong>${m.xp.toLocaleString()}</strong> / ${m.maxXp.toLocaleString()} XP</span><span><strong>${m.stars}</strong> / ${m.maxStars} ★</span>
        <span>${m.nextRank ? `${m.toNext.toLocaleString()} XP to ${esc(m.nextRank)}` : "Every pattern mastered"}</span></div>
    </div>`;

  const card = (lvl) => {
    const p = appState.progress[lvl.id] || { stars: 0, xp: 0 };
    const isCur = appState.currentLevel?.id === lvl.id;
    const isNext = m.nextUp?.id === lvl.id;
    const pct = Math.round((Math.min(p.xp || 0, lvl.xpReward) / Math.max(1, lvl.xpReward)) * 100);
    const hasSaved = drafts.has(GRAPH_KEY + lvl.id);
    const status = p.stars === 3 ? ["is-mastered", "Mastered"] : (p.xp || 0) > 0 || (p.stars || 0) > 0 || hasSaved ? ["is-progress", "In Progress"] : ["is-open", "Open"];
    return `<button type="button" class="level-card ${isCur ? "is-current" : ""} ${p.stars === 3 ? "is-mastered" : ""}" data-pick-level="${esc(lvl.id)}">
        <div class="level-card-top"><span class="level-code">${esc(lvl.code)}</span>
          ${isNext && !isCur ? `<span class="next-badge">Next up</span>` : ""}${isCur ? `<span class="cur-badge">Current</span>` : ""}
          <span class="level-stars">${starsHtml(p.stars || 0)}</span></div>
        <div class="level-card-name">${esc(lvl.title)}</div>
        <div class="level-card-axis map-axis">${esc(lvl.axis)}</div>
        <div class="level-card-inv" title="Core invariant: ${esc(lvl.invariant)}"><span>Invariant</span>${esc(String(lvl.invariant || "").trim())}</div>
        <div class="xp-row"><span class="xp-bar"><span style="width:${pct}%"></span></span><span class="xp-num">${Math.min(p.xp || 0, lvl.xpReward)}/${lvl.xpReward} XP</span></div>
        <div class="level-card-foot"><span class="status-chip ${status[0]}">${status[1]}</span>${hasSaved && !isCur ? `<span class="level-card-saved">Saved canvas</span>` : ""}</div>
      </button>`;
  };
  const sandbox = appState.levels.find((l) => !l.code.startsWith("P"));
  $("levels-grid").innerHTML =
    m.patterns.map(card).join("") +
    (sandbox
      ? `<button type="button" class="level-card sandbox-card ${appState.currentLevel?.id === sandbox.id ? "is-current" : ""}" data-pick-level="${esc(sandbox.id)}">
          <span class="type-tile type-database">${icon("database", 20)}</span>
          <div><div class="level-card-name">Freebuild Sandbox</div>
          <div class="level-card-axis">No rules. Write any SQLite schema, wire any topology, and hit it with real requests and curl.</div></div>
          <span class="sandbox-go">Open sandbox →</span></button>`
      : "");
  $("levels-grid").querySelectorAll("[data-pick-level]").forEach((btn) => {
    btn.addEventListener("click", () => {
      closeModals();
      const id = btn.getAttribute("data-pick-level");
      if (id !== appState.currentLevel?.id) loadLevel(id);
    });
  });
  openModal("levels-modal");
}

const SHORTCUTS = [
  [
    "Excalidraw tools",
    [
      ["1 / V", "Select — click, ⇧+click to multi-select, drag empty canvas for a marquee"],
      ["H", "Hand — drag to pan"],
      ["A / 5", "Arrow — wire two components (C also works)"],
      ["F / R", "Zone frame — drag a labelled boundary behind nodes"],
      ["T / 8", "Text note — or double-click empty canvas"],
      ["P / 7", "Freehand pen"],
      ["drag port", "Wire by dragging from a port dot — the target shows what the wire means"],
    ],
  ],
  [
    "View",
    [
      ["Space + drag", "Pan from any tool, wherever focus is (also middle-mouse drag)"],
      ["scroll", "Pan — two-finger trackpad scroll"],
      ["pinch / ⌘ + scroll", "Zoom at the cursor"],
      ["⇧ 1", "Zoom to fit everything"],
      ["⌘ 0", "Reset zoom to 100%"],
      ["⌘ + / ⌘ −", "Zoom in / out"],
    ],
  ],
  [
    "Edit",
    [
      ["⌘ A", "Select all"],
      ["⌘ D", "Duplicate selection (with its wires)"],
      ["Alt + drag", "Clone-drag: duplicate and drag the copy"],
      ["← ↑ ↓ →", "Nudge selection (⇧ = bigger step)"],
      ["⌫", "Delete selection"],
      ["double-click", "Rename a component / frame, edit a note"],
      ["⌘ Z / ⇧ ⌘ Z", "Undo / redo (50 steps, incl. Reset, Blank & Reference)"],
      ["Esc", "Back to Select · cancel · deselect"],
    ],
  ],
  [
    "Run & navigate",
    [
      ["S", "Send the selected request"],
      ["B", "Burst — fire 6 rapid requests"],
      ["⌘ ↵", "Run challenges"],
      ["← →", "Step hops in the Trace tab"],
      ["Alt 1–4", "Mission / Inspect / Trace / App"],
      ["[ / ]", "Previous / next drawer tab"],
      ["M", "Open the Pattern Map"],
      ["?", "This sheet"],
    ],
  ],
];

function openShortcuts() {
  const keys = (k) =>
    k
      .split(" / ")
      .map((alt) => alt.split(" ").map((x) => (x === "+" ? `<span class="kbd-plus">+</span>` : `<kbd>${esc(x)}</kbd>`)).join(""))
      .join(`<span class="kbd-or">or</span>`);
  $("shortcut-grid").innerHTML = SHORTCUTS.map(([group, rows]) => `<section><span class="kicker">${group}</span><dl>${rows.map(([k, d]) => `<div><dt>${keys(k)}</dt><dd>${esc(d)}</dd></div>`).join("")}</dl></section>`).join("");
  openModal("shortcuts-modal");
}

// ---- modal accessibility: focus moves in on open, Tab is trapped inside, focus returns on close

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const openModalEl = () => document.querySelector(".modal-scrim:not(.hidden)");
const modalOpen = () => Boolean(openModalEl());
const focusablesIn = (el) => [...el.querySelectorAll(FOCUSABLE)].filter((x) => x.offsetParent !== null || x === document.activeElement);
let modalOpener = null;

function openModal(id) {
  const el = $(id);
  if (!modalOpen()) modalOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.querySelectorAll(".modal-scrim").forEach((m) => m.classList.toggle("hidden", m !== el));
  const card = el.querySelector(".modal-card");
  card?.setAttribute("tabindex", "-1");
  (focusablesIn(el)[0] || card)?.focus();
}

function closeModals() {
  const wasOpen = modalOpen();
  document.querySelectorAll(".modal-scrim").forEach((m) => m.classList.add("hidden"));
  if (!wasOpen) return;
  const opener = modalOpener;
  modalOpener = null;
  if (opener?.isConnected) opener.focus();
}

/** Keep Tab / Shift+Tab cycling inside the open dialog. */
function trapModalTab(ev) {
  const el = openModalEl();
  if (!el) return;
  const list = focusablesIn(el);
  if (!list.length) return ev.preventDefault();
  const first = list[0];
  const last = list[list.length - 1];
  const active = document.activeElement;
  if (!el.contains(active)) {
    ev.preventDefault();
    first.focus();
  } else if (ev.shiftKey && (active === first || active === el.querySelector(".modal-card"))) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && active === last) {
    ev.preventDefault();
    first.focus();
  }
}

// ---------------------------------------------------------------- Closed-Book Mode (15:00 drill)

const drill = { remaining: DRILL_SECONDS, running: false, endsAt: 0, timer: null };

function paintDrill() {
  updateDrillPill($("pane-mission"), drill);
  // The clock is mirrored on the topbar Blank button so it stays visible from Inspect / Trace.
  const clock = $("blank-clock");
  clock.textContent = appState.closedBook && (drill.running || drill.remaining < DRILL_SECONDS) ? formatClock(drill.remaining) : "";
  clock.classList.toggle("hidden", !clock.textContent);
  $("btn-load-blank").classList.toggle("active", appState.closedBook);
  $("btn-load-blank").setAttribute("aria-pressed", appState.closedBook ? "true" : "false");
}

function stopDrill() {
  clearInterval(drill.timer);
  drill.timer = null;
  drill.running = false;
}

function resetDrill() {
  stopDrill();
  drill.remaining = DRILL_SECONDS;
}

function drillTick() {
  drill.remaining = Math.max(0, Math.ceil((drill.endsAt - Date.now()) / 1000));
  if (drill.remaining <= 0) {
    stopDrill();
    sound.chord();
    showToast("15:00 — time. Pens down: press Run challenges to score your closed-book design.", { ms: 5200, tone: "good" });
    if (appState.activeTab === "mission") renderMission();
  }
  paintDrill();
}

function drillAction(action) {
  if (action === "reset") resetDrill();
  else if (drill.running) {
    drill.remaining = Math.max(0, Math.ceil((drill.endsAt - Date.now()) / 1000));
    stopDrill();
  } else if (drill.remaining > 0) {
    drill.running = true;
    drill.endsAt = Date.now() + drill.remaining * 1000;
    drill.timer = setInterval(drillTick, 250);
  }
  if (appState.activeTab === "mission") renderMission();
  paintDrill();
}

function setClosedBook(on, { resetTimer = false } = {}) {
  const changed = appState.closedBook !== on;
  appState.closedBook = on;
  if (!on || resetTimer) resetDrill();
  if (changed) appState.contractOpen = true;
  paintDrill();
}

// ---------------------------------------------------------------- theme

function applyTheme(theme, persist = false) {
  document.documentElement.setAttribute("data-theme", theme);
  $("btn-theme").innerHTML = icon(theme === "dark" ? "sun" : "moon", 15);
  $("btn-theme").title = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // best-effort
    }
  }
}

// ---------------------------------------------------------------- shell bindings

function nodeAction(action) {
  const sel = appState.selected;
  if (sel?.kind !== "node") return;
  const f = appState.liveState?.nodes?.[sel.id]?.fault || {};
  if (action === "wire") canvas.setMode("connect", sel.id);
  else if (action === "crash") setFault(sel.id, { crashed: !f.crashed });
  else if (action === "slow") setFault(sel.id, { latencyMs: f.latencyMs > 0 ? 0 : 400 });
  else if (action === "duplicate") canvas.duplicateSelection();
  else if (action === "delete") canvas.deleteSelected();
}

// ---------------------------------------------------------------- export menu + sound

function setExportMenu(open) {
  $("export-menu").classList.toggle("hidden", !open);
  $("btn-export").setAttribute("aria-expanded", open ? "true" : "false");
  $("btn-export").classList.toggle("active", open);
}
const exportMenuOpen = () => !$("export-menu").classList.contains("hidden");

function exportExcalidraw() {
  const name = `${exportFileBase(appState.currentLevel)}.excalidraw`;
  try {
    canvas.closeEditor(true); // a note still being typed is committed first, so it is exported
    const scene = downloadExcalidraw(canvas.graph, canvas.annotations, name);
    showToast(`Exported ${name} · ${scene.elements.length} elements. Open it at excalidraw.com.`, { ms: 3200, tone: "good" });
  } catch (err) {
    showToast(`Excalidraw export failed: ${err.message || err}`, { tone: "error" });
  }
}

async function exportPng() {
  const name = `${exportFileBase(appState.currentLevel)}.png`;
  try {
    canvas.closeEditor(true); // a note still being typed is committed first, so it is exported
    canvas.clearFx();
    canvas.render();
    const out = await exportBoardPng(canvas, name, { scale: 2 });
    const how = out.scale >= 2 ? "2×" : `${out.scale.toFixed(2)}× · large board, capped at ${out.maxSide}px`;
    showToast(`Exported ${name} · ${out.width}×${out.height}px (${how}).`, { ms: 3000, tone: "good" });
  } catch (err) {
    showToast(`PNG export failed: ${err.message || err}`, { tone: "error" });
  }
}

function updateSoundUi() {
  const on = sound.enabled;
  const btn = $("btn-sound");
  btn.innerHTML = icon(on ? "volume" : "mute", 15);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.classList.toggle("is-on", on);
  btn.title = on ? "Sound on — soft pop when a packet lands. Click to mute." : "Sound off — click for quiet packet pops and a mastery chord.";
}

// ---------------------------------------------------------------- live terminal sync (SSE)

/** A `curl` against /sandbox/* from the learner's terminal: animate it and refresh live state. */
function onExternalTraffic(msg) {
  if (!msg?.trace?.hops || !appState.currentLevel) return;
  if (msg.workspaceId && msg.workspaceId !== WORKSPACE_ID) return; // traffic for another tab's workspace
  if (msg.levelId && msg.levelId !== appState.currentLevel.id) return;
  appState.lastTrace = msg.trace;
  appState.burst = null;
  applyLiveState(msg.state);
  afterTraffic({ quiet: true, traces: [msg.trace] });
  canvas.animateTrace(msg.trace, { live: true });
  if (!(msg.source === "app" && appState.activeTab === "app")) {
    const label = msg.source === "app" ? "Live App" : "Terminal curl";
    showToast(`${label} · HTTP ${msg.trace.status} · ${msg.trace.hops.length} hops · ${msg.trace.totalLatencyMs}ms`, { tone: msg.trace.status >= 500 ? "error" : "info" });
  }
}

/** SSE `evicted`: the server no longer holds this workspace — push the graph back automatically. */
async function onWorkspaceEvicted(msg) {
  if (msg?.workspaceId && msg.workspaceId !== WORKSPACE_ID) return; // another tab's workspace
  if (!appState.currentLevel) return;
  resetInspectorMemo(); // the rebuilt runtime starts with fresh rows: none of them are "new"
  await syncNow(); // POST /api/workspace/sync with appState.graph re-creates the runtime
  if (appState.activeTab === "inspector") renderInspector();
  showToast("The runtime recycled this tab's idle workspace — your design was re-synced; live rows start fresh.", { ms: 4200 });
}

function connectWorkspaceEvents() {
  if (typeof EventSource === "undefined") return;
  const es = new EventSource(`/api/workspace/events?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`);
  es.addEventListener("traffic", (ev) => {
    try {
      onExternalTraffic(JSON.parse(ev.data));
    } catch {
      // ignore a malformed frame; the stream reconnects on its own
    }
  });
  // The runtime dropped this tab's workspace (LRU eviction): rebuild it from the canvas, which is
  // the source of truth for the graph. Live rows start fresh; the design is untouched.
  es.addEventListener("evicted", (ev) => {
    let msg = null;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      // a bare `evicted` frame is still an eviction notice
    }
    onWorkspaceEvicted(msg);
  });
  let streamed = false;
  es.addEventListener("ready", () => {
    $("live-dock").classList.add("is-streaming");
    // A re-established stream may mean the runtime restarted and lost the workspace: re-sync.
    if (streamed && appState.currentLevel) syncNow();
    streamed = true;
  });
  es.onerror = () => $("live-dock").classList.remove("is-streaming");
}

function bindShellControls() {
  document.querySelectorAll("[data-ico]").forEach((el) => (el.outerHTML = icon(el.getAttribute("data-ico"), 14)));
  $("hud-rank-ico").innerHTML = icon("trophy", 15);

  document.querySelectorAll(".drawer-tab").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.getAttribute("data-tab"))));
  document.querySelectorAll("[data-tool]").forEach((btn) => btn.addEventListener("click", () => canvas.setMode(btn.getAttribute("data-tool"))));
  document.querySelectorAll("[data-node-action]").forEach((btn) => btn.addEventListener("click", () => nodeAction(btn.getAttribute("data-node-action"))));
  document.querySelectorAll("[data-close-modal]").forEach((btn) => btn.addEventListener("click", closeModals));
  document.querySelectorAll(".modal-scrim").forEach((m) =>
    m.addEventListener("click", (ev) => {
      if (ev.target === m) closeModals();
    })
  );

  $("btn-cancel-connect").addEventListener("click", () => canvas.setMode("select"));
  $("btn-callout-close").addEventListener("click", () => canvas.clearSpotlight());
  $("btn-replay-dismiss").addEventListener("click", () => {
    canvas.clearFx();
    canvas.clearSpotlight();
    clearReplay();
    canvas.render();
  });
  $("btn-zoom-fit").addEventListener("click", () => canvas.fitToView());
  $("btn-zoom-in").addEventListener("click", () => canvas.zoomBy(1.15));
  $("btn-zoom-out").addEventListener("click", () => canvas.zoomBy(1 / 1.15));
  $("btn-zoom-reset").addEventListener("click", () => canvas.resetZoom());
  $("btn-undo").addEventListener("click", () => timeTravel(-1));
  $("btn-redo").addEventListener("click", () => timeTravel(1));
  $("btn-sketch-toggle").addEventListener("click", (ev) => {
    const on = canvas.toggleSketch();
    ev.currentTarget.classList.toggle("active", on);
    ev.currentTarget.setAttribute("aria-pressed", on ? "true" : "false");
  });

  $("btn-export").addEventListener("click", (ev) => {
    ev.stopPropagation();
    setExportMenu(!exportMenuOpen());
  });
  $("btn-export-excalidraw").addEventListener("click", () => {
    setExportMenu(false);
    exportExcalidraw();
  });
  $("btn-export-png").addEventListener("click", () => {
    setExportMenu(false);
    exportPng();
  });
  document.addEventListener("pointerdown", (ev) => {
    if (exportMenuOpen() && !ev.target.closest?.(".export-wrap")) setExportMenu(false);
    if (backpackOpen() && !ev.target.closest?.("#backpack-pop, #btn-backpack")) setBackpack(false);
  });
  $("btn-backpack").addEventListener("click", () => setBackpack(!backpackOpen()));

  $("btn-sound").addEventListener("click", () => {
    const on = sound.toggle();
    updateSoundUi();
    showToast(on ? "Sound on — a soft pop when packets land, a chord on 3★." : "Sound muted.", { ms: 1600 });
  });
  updateSoundUi();

  $("btn-quick-send").addEventListener("click", fireLiveRequest);
  $("btn-quick-burst").addEventListener("click", fireBurstRequest);
  $("btn-run-challenges").addEventListener("click", runChallenges);
  $("btn-load-starter").addEventListener("click", () => appState.currentLevel && loadLevel(appState.currentLevel.id, "starter"));
  $("btn-load-blank").addEventListener("click", () => appState.currentLevel && loadLevel(appState.currentLevel.id, "blank"));
  $("btn-load-solution").addEventListener("click", () => {
    if (!appState.currentLevel?.solutionGraph) return showToast("The sandbox has no reference design — build freely.");
    loadLevel(appState.currentLevel.id, "solution");
  });
  $("btn-clear-faults").addEventListener("click", async () => {
    const res = await api("/api/workspace/fault", "POST", { clearAll: true });
    if (!res) return;
    applyLiveState(res.state, { inspector: "full" });
    showToast("All components healed.");
  });

  $("btn-open-levels").addEventListener("click", openLevelsModal);
  $("hud-mastery").addEventListener("click", openLevelsModal);
  $("btn-shortcuts").addEventListener("click", openShortcuts);
  $("btn-theme").addEventListener("click", () => applyTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark", true));

  $("canvas-wrap").addEventListener(
    "pointerdown",
    (ev) => {
      appState.kbdFocus = "canvas";
      if (ev.target.closest?.("#canvas-svg")) hideToast(); // a new canvas gesture never works under a stale toast
    },
    true
  );
  document.querySelector(".studio-drawer").addEventListener("pointerdown", () => (appState.kbdFocus = "drawer"), true);

  window.addEventListener("keydown", onKeyDown);
}

const TAB_ORDER = ["mission", "inspector", "trace", "app"];
const TOOL_KEYS = { v: "select", 1: "select", h: "hand", a: "connect", c: "connect", 5: "connect", f: "frame", r: "frame", t: "text", 8: "text", p: "pen", 7: "pen" };

function onKeyDown(ev) {
  const mod = ev.metaKey || ev.ctrlKey;
  const tag = document.activeElement?.tagName;
  const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(tag) || document.activeElement?.isContentEditable;
  const key = ev.key;
  const lower = key.length === 1 ? key.toLowerCase() : key;

  if (key === "Escape") {
    if (exportMenuOpen()) return setExportMenu(false);
    if (backpackOpen()) {
      setBackpack(false);
      return $("btn-backpack").focus();
    }
    if (modalOpen()) return closeModals();
    if (typing) return document.activeElement.blur();
    canvas.setMode("select");
    canvas.clearSpotlight();
    if (canvas.sel.length) canvas.setSelection([]);
    return;
  }
  if (modalOpen()) {
    if (key === "Tab") trapModalTab(ev);
    return;
  }

  if (mod && key === "Enter") {
    ev.preventDefault();
    if (typing && document.activeElement.closest("#req-editor")) fireLiveRequest();
    else runChallenges();
    return;
  }
  if (typing) return; // native text editing (incl. native undo) wins inside fields

  // ---- ⌘ / Ctrl chords
  if (mod) {
    if (lower === "z") {
      ev.preventDefault();
      timeTravel(ev.shiftKey ? 1 : -1);
    } else if (lower === "y") {
      ev.preventDefault();
      timeTravel(1);
    } else if (lower === "d") {
      ev.preventDefault(); // never let the browser bookmark the page mid-diagram
      if (canvas.sel.length) canvas.duplicateSelection();
    } else if (lower === "a") {
      ev.preventDefault();
      const n = canvas.selectAll();
      if (n) showToast(`${n} item${n === 1 ? "" : "s"} selected.`, { ms: 1200 });
    } else if (key === "0") {
      ev.preventDefault();
      canvas.resetZoom();
    } else if (key === "=" || key === "+") {
      ev.preventDefault();
      canvas.zoomBy(1.15);
    } else if (key === "-" || key === "_") {
      ev.preventDefault();
      canvas.zoomBy(1 / 1.15);
    }
    return;
  }

  // ---- drawer tabs live on Alt+1/2/3/4 and [ ], so a bare 1 is always Excalidraw's Select
  if (ev.altKey) {
    const m = /^Digit([1234])$/.exec(ev.code || "");
    if (m) {
      ev.preventDefault();
      switchTab(TAB_ORDER[Number(m[1]) - 1]);
    }
    return;
  }
  if (key === "[" || key === "]") {
    const i = TAB_ORDER.indexOf(appState.activeTab);
    switchTab(TAB_ORDER[(i + (key === "]" ? 1 : TAB_ORDER.length - 1)) % TAB_ORDER.length]);
    return;
  }

  // ---- Excalidraw: ⇧1 zooms to fit everything
  if (ev.code === "Digit1" && ev.shiftKey) {
    ev.preventDefault();
    canvas.fitToView();
    return;
  }

  if (key === "?") {
    openShortcuts();
  } else if (!ev.shiftKey && TOOL_KEYS[lower]) {
    const tool = TOOL_KEYS[lower];
    canvas.setMode(tool, tool === "connect" && appState.selected?.kind === "node" ? appState.selected.id : null);
  } else if (lower === "s") {
    fireLiveRequest();
  } else if (lower === "b") {
    fireBurstRequest();
  } else if (lower === "m") {
    openLevelsModal();
  } else if ((key === "Backspace" || key === "Delete") && canvas.sel.length) {
    ev.preventDefault();
    canvas.deleteSelected();
  } else if (key.startsWith("Arrow")) {
    const horizontal = key === "ArrowLeft" || key === "ArrowRight";
    const movable = canvas.sel.some((x) => x.kind !== "edge");
    const stepTrace = appState.activeTab === "trace" && appState.lastTrace && horizontal && (appState.kbdFocus === "drawer" || !movable);
    if (stepTrace) {
      ev.preventDefault();
      selectHop(appState.activeHop < 0 ? 0 : appState.activeHop + (key === "ArrowRight" ? 1 : -1));
    } else if (movable) {
      ev.preventDefault();
      const step = ev.shiftKey ? 48 : 12;
      canvas.nudgeSelected(key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0, key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0);
    }
  }
}

async function init() {
  applyTheme(document.documentElement.getAttribute("data-theme") || "dark");
  buildRail();
  bindShellControls();
  updateUndoUi();
  const res = await api("/api/levels");
  appState.levels = res?.levels || [];
  if (!appState.levels.length) {
    $("hud-level-title").textContent = "Runtime offline";
    return;
  }
  updateHud();
  const last = store.get(LAST_LEVEL_KEY);
  const startId = appState.levels.some((l) => l.id === last) ? last : "07-job-scheduler";
  await loadLevel(startId);
  connectWorkspaceEvents();
}

init();

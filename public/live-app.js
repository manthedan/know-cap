import { esc, statusClass } from "./util.js";

/**
 * Live Sample Mini-Apps — real interactive frontends hitting `/sandbox/v1/*` on the learner's
 * live workspace (with `X-Workspace-Id`). Where domains overlap, levels share a compact archetype
 * so all 12 core patterns + Dynamic Freebuild CRUD feel cohesive without bloat.
 */
export const LIVE_APP_META = {
  "11-chat-delivery": {
    archetype: "messenger",
    appName: "PulseChat",
    subtitle: "Two-phone client · /sandbox/v1/chat/*",
    tagline: "Send messages as Alice, simulate flaky Wi-Fi double-sends, or take Bob offline and reconnect.",
  },
  "10-corpus-search": {
    archetype: "search",
    appName: "CorpusFind",
    subtitle: "Search engine · /sandbox/v1/search",
    tagline: "Query across your search shards, publish new docs live, and watch shard crashes or tail latency.",
  },
  "12-versioned-pastebin": {
    archetype: "docs_cas",
    appName: "SnapDoc",
    subtitle: "Collaborative pastebin · /sandbox/v1/docs/versions",
    tagline: "Edit the same doc from Alice & Bob's tabs or paste a 500 KB RFC to test CAS and S3 blob offload.",
  },
  "20-multi-tenant-authz": {
    archetype: "docs_authz",
    appName: "VaultDocs",
    subtitle: "Multi-tenant workspace · /sandbox/v1/authz/*",
    tagline: "Browse docs as Alice while an admin revokes her team access — see stale cache or search leaks live.",
  },
  "13-live-log-streamer": {
    archetype: "console_logs",
    appName: "BuildStream CI",
    subtitle: "Live log terminal · /sandbox/v1/runs",
    tagline: "Run a build, drop Wi-Fi mid-stream to test Last-Event-ID replay, or cancel an active runner.",
  },
  "07-job-scheduler": {
    archetype: "console_jobs",
    appName: "RenderQueue",
    subtitle: "Job dashboard · /sandbox/v1/jobs",
    tagline: "Enqueue jobs, send a poison payload, or flood Team Whale ahead of Team Small.",
  },
  "19-metering-metrics-pipeline": {
    archetype: "console_billing",
    appName: "TokenBill",
    subtitle: "Usage & invoice portal · /sandbox/v1/usage",
    tagline: "Fire a 3× retry storm, seal the monthly invoice, then send late usage after cutoff.",
  },
  "18-contention-reservations": {
    archetype: "checkout_seats",
    appName: "FrontRow Tickets",
    subtitle: "Seat checkout · /sandbox/v1/holds",
    tagline: "Hold & confirm seat A12, launch a 10-buyer flash sale, or trigger a GC-paused zombie holder.",
  },
  "21-durable-workflows": {
    archetype: "checkout_workflow",
    appName: "CartFlow",
    subtitle: "Durable checkout · /sandbox/v1/workflows",
    tagline: "Run Reserve → Charge $49 → Ship, crash right after charging Stripe, or fail shipping for Saga rollback.",
  },
  "08-rate-limiter": {
    archetype: "checkout_quota",
    appName: "EdgeGate API",
    subtitle: "Quota playground · /sandbox/v1/check",
    tagline: "Burn through an API key's quota, fire a simultaneous 2-gateway race, or crash Redis on the canvas.",
  },
  "17-distributed-cache-routing": {
    archetype: "kv_cache",
    appName: "PromptCache",
    subtitle: "Hot-key storefront · /sandbox/v1/kv/:key",
    tagline: "Read & update keys, trigger a 10× viral stampede, and watch L1 / L2 hits vs SQLite origin reads.",
  },
  "22-replicated-kv-store": {
    archetype: "kv_flags",
    appName: "FlagVault",
    subtitle: "Feature flag console · /sandbox/v1/kv/:key",
    tagline: "Toggle flags, switch follower vs strong reads, crash Primary, or fire a Term-1 zombie leader write.",
  },
  sandbox: {
    archetype: "dynamic_crud",
    appName: "SchemaApp",
    subtitle: "Auto-generated CRUD · /sandbox/v1/<table>",
    tagline: "Live admin UI built straight from your SQLite DDL. Edit CREATE TABLE in Inspect and watch this rebuild.",
  },
};

export function describeLiveApp(levelId) {
  return LIVE_APP_META[levelId] || LIVE_APP_META.sandbox;
}

/** Pulls SQLite tables from the current workspace live state snapshot (first DB node with tables). */
function getSqliteTables(liveState) {
  const nodes = Object.values(liveState?.nodes || {});
  const out = [];
  for (const n of nodes) {
    if (n?.sqlite?.tables?.length) {
      for (const t of n.sqlite.tables) out.push({ nodeId: n.id, nodeLabel: n.label, ...t });
    }
  }
  return out;
}

function getTable(liveState, name) {
  return getSqliteTables(liveState).find((t) => t.name === name) || null;
}

/**
 * Mounts an interactive sample frontend inside `container` (Studio's App tab or standalone pop-out).
 * Every user action fires a real HTTP request to `/sandbox/v1/*` carrying `X-Workspace-Id`.
 */
export function createLiveAppController({
  container,
  getWorkspaceId,
  getLevelId,
  getLiveState,
  onSyncNeeded = null,
  standalone = false,
}) {
  // Lightweight per-level UI session state (reset when switching levels)
  const ui = {
    levelId: null,
    busy: false,
    lastCall: null, // { method, path, status, ms, error, violations }
    // B04 Messenger
    chatConv: "conv_team",
    chatDraft: "Deploying v2 now!",
    chatBobOffline: false,
    chatBobLastSeq: 0,
    chatMessages: [], // Alice's view + Bob's view
    chatBobMessages: [],
    chatAlert: null,
    // B03 Search
    searchQuery: "raft",
    searchRes: null,
    pubOpen: false,
    pubTitle: "Zanzibar Watermark",
    pubBody: "Instant query-time ACL checks without reindexing search shards.",
    // B05 Pastebin
    docId: "rfc_001",
    docAliceText: "v1 — Initial systems architecture spec.",
    docAliceVer: 0,
    docBobText: "v1 — Bob's concurrent edit.",
    docBobVer: 0,
    docLastRes: null,
    // B10 AuthZ
    authzCheck: null,
    authzSearch: null,
    authzRevoked: false,
    // B06 CI Logs
    logRunId: null,
    logLines: [],
    logMeta: null,
    // B01 Jobs
    jobTenant: "team_small",
    jobType: "resize-images",
    jobPoison: false,
    jobNote: null,
    // B09 Billing
    billOrg: "org_acme",
    billNote: null,
    // B08 Reservations
    seatItem: "seat_A12",
    seatHold: null,
    seatLog: [],
    // B11 Workflows
    wfResult: null,
    // B02 Rate Limiter
    rlKey: "key_live_demo",
    rlCost: 1,
    rlLog: [],
    // B07 Cache
    kvKey: "hotkey_viral",
    kvVal: "cached_prompt_v1",
    kvLast: null,
    // B12 Replicated KV
    flagKey: "dark_mode_v2",
    flagVal: "ON",
    flagReadMode: "follower",
    flagLast: null,
    // Sandbox CRUD
    crudTable: null,
    crudRows: null,
    crudCached: false,
    crudForm: {},
    crudEditingId: null,
  };

  function resetForLevel(levelId) {
    ui.levelId = levelId;
    ui.lastCall = null;
    ui.chatMessages = [];
    ui.chatBobMessages = [];
    ui.chatBobOffline = false;
    ui.chatBobLastSeq = 0;
    ui.chatAlert = null;
    ui.searchRes = null;
    ui.docAliceVer = 0;
    ui.docBobVer = 0;
    ui.docLastRes = null;
    ui.authzCheck = null;
    ui.authzSearch = null;
    ui.authzRevoked = false;
    ui.logRunId = null;
    ui.logLines = [];
    ui.logMeta = null;
    ui.jobNote = null;
    ui.billNote = null;
    ui.seatHold = null;
    ui.seatLog = [];
    ui.wfResult = null;
    ui.rlLog = [];
    ui.kvLast = null;
    ui.flagLast = null;
    ui.crudTable = null;
    ui.crudRows = null;
    ui.crudForm = {};
    ui.crudEditingId = null;
  }

  /** Fires a real HTTP call through `/sandbox/v1/...` on the active workspace. */
  async function callSandbox({ method = "GET", path = "/v1/items", query = null, headers = {}, body = null, simOptions = null }) {
    if (onSyncNeeded) await onSyncNeeded();
    ui.busy = true;
    render({ force: true });
    const qs = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== "")).toString() : "";
    const fullPath = qs ? `${path}${path.includes("?") ? "&" : "?"}${qs}` : path;
    const reqHeaders = {
      "X-Workspace-Id": getWorkspaceId(),
      "X-Live-App": "1",
      ...headers,
    };
    if (simOptions && Object.keys(simOptions).length) {
      reqHeaders["X-Sim-Options"] = JSON.stringify(simOptions);
    }
    const init = { method, headers: reqHeaders };
    if (body != null && method !== "GET" && method !== "HEAD") {
      reqHeaders["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    try {
      const res = await fetch(`/sandbox${fullPath}`, init);
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      ui.lastCall = {
        method,
        path: fullPath,
        status: res.status,
        ms: data._latencyMs ?? 0,
        hops: data._hops ?? 0,
        error: res.status >= 400 ? data.error || `HTTP ${res.status}` : null,
        violations: Array.isArray(data._violations) ? data._violations : [],
      };
      return { status: res.status, data };
    } catch (err) {
      ui.lastCall = { method, path: fullPath, status: 0, ms: 0, hops: 0, error: err.message || "Network error", violations: [] };
      return { status: 0, data: { error: err.message } };
    } finally {
      ui.busy = false;
      render({ force: true });
    }
  }

  function renderErrorBanner() {
    const c = ui.lastCall;
    if (!c) return "";
    const broken = c.status === 0 || c.status === 502 || c.status === 503 || c.status === 500 || (c.status === 400 && /No Client|No tables/i.test(c.error || ""));
    if (broken) {
      return `<div class="la-banner is-bad">
        <strong>HTTP ${c.status || "ERR"} · Backend Unavailable</strong>
        <span>${esc(c.error || "Request failed")} — wire or heal your components on the canvas to bring this app online.</span>
      </div>`;
    }
    if (c.violations?.length) {
      const v = c.violations[0];
      return `<div class="la-banner is-warn">
        <strong>⚠ ${esc(v.code)}</strong>
        <span>${esc(v.message)}</span>
      </div>`;
    }
    return "";
  }

  function renderCallStrip() {
    const c = ui.lastCall;
    if (!c) {
      return `<div class="la-strip"><span class="la-strip-hint">Every click fires a real <code>/sandbox</code> HTTP request into your live architecture.</span></div>`;
    }
    const cls = statusClass(c.status);
    return `<div class="la-strip">
      <span class="la-status ${cls}">${c.status || "ERR"}</span>
      <code class="la-strip-path">${esc(c.method)} /sandbox${esc(c.path)}</code>
      <span class="la-strip-meta">${c.hops} hop${c.hops === 1 ? "" : "s"} · ${c.ms}ms</span>
    </div>`;
  }

  /* ───────────────────────── Archetype 1: Messenger (B04) ───────────────────────── */
  function renderMessenger(liveState) {
    const table = getTable(liveState, "messages");
    const dbMsgs = (table?.rows || []).filter((r) => r.conversation_id === ui.chatConv);
    const aliceMsgs = dbMsgs.length ? dbMsgs : ui.chatMessages;
    const bobMsgs = ui.chatBobOffline ? ui.chatBobMessages : aliceMsgs;
    return `
      ${ui.chatAlert ? `<div class="la-banner ${ui.chatAlert.tone}">${esc(ui.chatAlert.text)}</div>` : ""}
      <div class="la-split-phones">
        <div class="la-phone">
          <div class="la-phone-head"><strong>Alice</strong><span class="la-pill is-good">Online</span></div>
          <div class="la-bubbles">
            ${aliceMsgs.length ? aliceMsgs.map((m) => `<div class="la-bub is-me"><span class="la-bub-seq">#${m.seq ?? "?"}</span>${esc(m.body)}</div>`).join("") : '<div class="la-empty">Send a message below</div>'}
          </div>
        </div>
        <div class="la-phone">
          <div class="la-phone-head"><strong>Bob</strong><span class="la-pill ${ui.chatBobOffline ? "is-bad" : "is-good"}">${ui.chatBobOffline ? "Offline" : "Synced"}</span></div>
          <div class="la-bubbles">
            ${bobMsgs.length ? bobMsgs.map((m) => `<div class="la-bub"><span class="la-bub-seq">#${m.seq ?? "?"}</span>${esc(m.body)}</div>`).join("") : '<div class="la-empty">Waiting for messages…</div>'}
          </div>
        </div>
      </div>
      <div class="la-form-row">
        <input class="la-input" data-bind="chatDraft" value="${esc(ui.chatDraft)}" placeholder="Message from Alice…" />
        <button type="button" class="btn btn-primary btn-xs" data-act="chat-send" ${ui.busy ? "disabled" : ""}>Send</button>
      </div>
      <div class="la-btn-row">
        <button type="button" class="btn btn-quiet btn-xs" data-act="chat-dup" ${ui.busy ? "disabled" : ""}>Flaky Wi-Fi (2× send)</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="chat-toggle-bob" ${ui.busy ? "disabled" : ""}>${ui.chatBobOffline ? "Reconnect Bob (sync)" : "Take Bob offline"}</button>
      </div>`;
  }

  /* ───────────────────────── Archetype 2: Search (B03) ───────────────────────── */
  function renderSearch() {
    const r = ui.searchRes;
    const lat = r?.max_shard_latency_ms ?? r?.shard_latency_ms ?? null;
    return `
      <div class="la-form-row">
        <input class="la-input" data-bind="searchQuery" value="${esc(ui.searchQuery)}" placeholder="Search distributed corpus…" />
        <button type="button" class="btn btn-primary btn-xs" data-act="search-go" ${ui.busy ? "disabled" : ""}>Search</button>
      </div>
      <div class="la-chips">
        ${["raft", "hashing", "zanzibar", "sharding"].map((q) => `<button type="button" class="la-chip" data-act="search-chip" data-q="${q}">${q}</button>`).join("")}
        <button type="button" class="la-chip is-accent" data-act="search-toggle-pub">${ui.pubOpen ? "Hide publish" : "+ Publish doc"}</button>
      </div>
      ${ui.pubOpen ? `<div class="la-card-sub">
        <input class="la-input" data-bind="pubTitle" value="${esc(ui.pubTitle)}" placeholder="Document title" />
        <textarea class="la-textarea" rows="2" data-bind="pubBody">${esc(ui.pubBody)}</textarea>
        <button type="button" class="btn btn-solid btn-xs" data-act="search-publish" ${ui.busy ? "disabled" : ""}>PUT /v1/documents</button>
      </div>` : ""}
      ${r ? `<div class="la-meta-row">
        <span>${(r.results || []).length} result${(r.results || []).length === 1 ? "" : "s"}</span>
        ${lat != null ? `<span class="la-pill ${lat > 180 ? "is-bad" : r.hedged_saved ? "is-good" : ""}">${lat}ms${r.hedged_saved ? " · HEDGED" : ""}</span>` : ""}
        ${r.degraded ? '<span class="la-pill is-warn">PARTIAL RESULTS</span>' : ""}
      </div>
      <div class="la-list">
        ${(r.results || []).length
          ? r.results.map((d) => `<div class="la-hit"><strong>${esc(d.title || d.doc_id)}</strong><span class="la-hit-score">${d.score != null ? `score ${d.score}` : esc(d.doc_id)}</span><p>${esc(d.snippet || "")}</p></div>`).join("")
          : '<div class="la-empty">No matching documents.</div>'}
      </div>` : '<div class="la-empty">Click Search or a topic chip to fan out across your search shards.</div>'}`;
  }

  /* ───────────────────────── Archetype 3A: Docs CAS (B05) ───────────────────────── */
  function renderDocsCas(liveState) {
    const docsTbl = getTable(liveState, "docs");
    const docRow = docsTbl?.rows?.find((r) => r.doc_id === ui.docId);
    const head = docRow ? Number(docRow.head_version) : Math.max(ui.docAliceVer, ui.docBobVer);
    return `
      <div class="la-meta-row">
        <strong>${esc(ui.docId)}</strong>
        <span class="la-pill is-info">SQLite head: v${head}</span>
        ${ui.docLastRes?.storage_mode ? `<span class="la-pill ${ui.docLastRes.storage_mode === "blob" ? "is-good" : "is-warn"}">${esc(ui.docLastRes.storage_mode)}${ui.docLastRes.deduplicated ? " · CAS DEDUP" : ""}</span>` : ""}
      </div>
      <div class="la-split-phones">
        <div class="la-phone">
          <div class="la-phone-head"><strong>Alice</strong><span class="la-pill">base v${ui.docAliceVer}</span></div>
          <textarea class="la-textarea" rows="3" data-bind="docAliceText">${esc(ui.docAliceText)}</textarea>
          <button type="button" class="btn btn-primary btn-xs" data-act="doc-save-alice" ${ui.busy ? "disabled" : ""}>Save as Alice</button>
        </div>
        <div class="la-phone">
          <div class="la-phone-head"><strong>Bob</strong><span class="la-pill">base v${ui.docBobVer}</span></div>
          <textarea class="la-textarea" rows="3" data-bind="docBobText">${esc(ui.docBobText)}</textarea>
          <button type="button" class="btn btn-quiet btn-xs" data-act="doc-save-bob" ${ui.busy ? "disabled" : ""}>Save as Bob (stale?)</button>
        </div>
      </div>
      <div class="la-btn-row">
        <button type="button" class="btn btn-quiet btn-xs" data-act="doc-big" ${ui.busy ? "disabled" : ""}>Paste 500 KB RFC</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="doc-fetch" ${ui.busy ? "disabled" : ""}>GET latest</button>
      </div>
      ${ui.docLastRes?.error ? `<div class="la-banner is-good"><strong>409 Protected!</strong><span>${esc(ui.docLastRes.error)} (expected v${ui.docLastRes.expected_version}, head is v${ui.docLastRes.current_version})</span></div>` : ""}`;
  }

  /* ───────────────────────── Archetype 3B: AuthZ Workspace (B10) ───────────────────────── */
  function renderDocsAuthz(liveState) {
    const rev = liveState?.authzRevision ?? 1;
    const chk = ui.authzCheck;
    const srch = ui.authzSearch;
    const secretLeaked = ui.authzRevoked && chk?.allowed;
    return `
      <div class="la-meta-row">
        <span>Signed in as <strong>user:alice</strong></span>
        <span class="la-pill">rev ${rev}</span>
        ${ui.authzRevoked ? '<span class="la-pill is-bad">REVOKED FROM team:eng</span>' : '<span class="la-pill is-good">member of team:eng</span>'}
      </div>
      <div class="la-btn-row">
        <button type="button" class="btn btn-primary btn-xs" data-act="authz-check" ${ui.busy ? "disabled" : ""}>Open doc:secret</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="authz-search" ${ui.busy ? "disabled" : ""}>Search Docs</button>
        <button type="button" class="btn btn-danger btn-xs" data-act="authz-revoke" ${ui.busy ? "disabled" : ""}>Admin: Revoke Alice</button>
      </div>
      ${chk ? `<div class="la-card-sub">
        <div class="la-meta-row">
          <strong>doc:secret</strong>
          <span class="la-pill ${secretLeaked ? "is-bad" : chk.allowed ? "is-good" : "is-warn"}">${chk.allowed ? (secretLeaked ? "LEAKED (STALE ALLOW)" : "ALLOWED") : "403 / DENIED"}</span>
        </div>
        <span class="la-sub-note">${chk.cached ? `Served from cache (rev ${chk.evaluated_at_revision})` : `Evaluated on Tuple Store (rev ${chk.evaluated_at_revision ?? rev})`}</span>
      </div>` : ""}
      ${srch ? `<div class="la-list">
        ${(srch.docs || []).map((d) => `<div class="la-hit"><strong>${esc(d.title || d.doc_id)}</strong><span class="la-pill ${d.doc_id === "doc:secret" && ui.authzRevoked ? "is-bad" : ""}">${esc(d.doc_id)}</span></div>`).join("")}
      </div>` : ""}`;
  }

  /* ───────────────────────── Archetype 4A: CI Log Streamer (B06) ───────────────────────── */
  function renderConsoleLogs() {
    return `
      <div class="la-btn-row">
        <button type="button" class="btn btn-primary btn-xs" data-act="logs-start" ${ui.busy ? "disabled" : ""}>Start Build</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="logs-drop" ${ui.busy ? "disabled" : ""}>Drop Wi-Fi (5–10) & Resume</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="logs-cancel" ${ui.busy ? "disabled" : ""}>Cancel Mid-Run</button>
      </div>
      ${ui.logMeta ? `<div class="la-meta-row">
        <strong>${esc(ui.logRunId || "run")}</strong>
        <span class="la-pill ${ui.logMeta.lost ? "is-bad" : ui.logMeta.cancelled ? "is-warn" : "is-good"}">${esc(ui.logMeta.badge)}</span>
      </div>` : ""}
      <div class="la-terminal">
        ${ui.logLines.length
          ? ui.logLines.map((l) => `<div class="la-term-line ${l.cls || ""}">${esc(l.text)}</div>`).join("")
          : '<div class="la-term-line is-dim">$ ready — click Start Build or Drop Wi-Fi &amp; Resume</div>'}
      </div>`;
  }

  /* ───────────────────────── Archetype 4B: Job Dashboard (B01) ───────────────────────── */
  function renderConsoleJobs(liveState) {
    const jobs = getTable(liveState, "jobs")?.rows || [];
    const dlq = getTable(liveState, "dlq_jobs")?.rows || [];
    return `
      <div class="la-form-row">
        <select class="la-input" data-bind="jobTenant">
          <option value="team_small" ${ui.jobTenant === "team_small" ? "selected" : ""}>team_small</option>
          <option value="team_whale" ${ui.jobTenant === "team_whale" ? "selected" : ""}>team_whale</option>
        </select>
        <label class="la-check"><input type="checkbox" data-bind-check="jobPoison" ${ui.jobPoison ? "checked" : ""} /> Poison</label>
        <button type="button" class="btn btn-primary btn-xs" data-act="job-submit" ${ui.busy ? "disabled" : ""}>Enqueue</button>
      </div>
      <div class="la-btn-row">
        <button type="button" class="btn btn-quiet btn-xs" data-act="job-flood" ${ui.busy ? "disabled" : ""}>Flood 6 Whale + 2 Small</button>
      </div>
      <div class="la-meta-row">
        <span>SQLite jobs: <strong>${jobs.length}</strong></span>
        <span class="la-pill ${dlq.length ? "is-warn" : ""}">DLQ: ${dlq.length}</span>
      </div>
      <div class="la-list">
        ${jobs.slice(-6).reverse().map((j) => `<div class="la-hit"><strong>${esc(j.id)}</strong><span class="la-pill ${j.status === "DONE" ? "is-good" : j.status === "DLQ" ? "is-warn" : "is-bad"}">${esc(j.status)}</span><p>${esc(j.tenant_id)} · attempts ${j.attempts}</p></div>`).join("") || '<div class="la-empty">No jobs yet — enqueue one above.</div>'}
      </div>`;
  }

  /* ───────────────────────── Archetype 4C: Billing Portal (B09) ───────────────────────── */
  function renderConsoleBilling(liveState) {
    const rollups = getTable(liveState, "dashboard_rollups")?.rows || [];
    const invoices = getTable(liveState, "invoice_ledger")?.rows || [];
    const r = rollups.find((x) => x.org_id === ui.billOrg);
    const inv = invoices.find((x) => x.org_id === ui.billOrg);
    return `
      <div class="la-card-sub">
        <div class="la-meta-row">
          <strong>${esc(ui.billOrg)} · 2026-11</strong>
          ${inv?.sealed ? '<span class="la-pill is-info">INVOICE SEALED</span>' : '<span class="la-pill">OPEN PERIOD</span>'}
        </div>
        <div class="la-kpi-grid">
          <div class="la-kpi"><span>Live Rollup</span><strong>$${((r?.total_cost_cents || 0) / 100).toFixed(2)}</strong></div>
          <div class="la-kpi"><span>Sealed Total</span><strong>${inv ? `$${(inv.total_cost_cents / 100).toFixed(2)}` : "—"}</strong></div>
          <div class="la-kpi"><span>Adjustments</span><strong>${inv ? `+$${((inv.adjustment_cents || 0) / 100).toFixed(2)}` : "—"}</strong></div>
        </div>
      </div>
      <div class="la-btn-row">
        <button type="button" class="btn btn-primary btn-xs" data-act="bill-emit" ${ui.busy ? "disabled" : ""}>Emit $0.10</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="bill-retry" ${ui.busy ? "disabled" : ""}>3× Retry Storm</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="bill-seal" ${ui.busy ? "disabled" : ""}>Seal Invoice</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="bill-late" ${ui.busy ? "disabled" : ""}>Late $0.20 Event</button>
      </div>`;
  }

  /* ───────────────────────── Archetype 5A: Reservations (B08) ───────────────────────── */
  function renderCheckoutSeats(liveState) {
    const inv = getTable(liveState, "inventory")?.rows?.find((r) => r.item_id === ui.seatItem);
    const status = inv?.status || "AVAILABLE";
    return `
      <div class="la-card-sub">
        <div class="la-meta-row">
          <strong>Concert Seat · ${esc(ui.seatItem)}</strong>
          <span class="la-pill ${status === "CONFIRMED" ? "is-good" : status === "HELD" ? "is-warn" : ""}">${esc(status)}</span>
        </div>
        <span class="la-sub-note">${inv?.owner_id ? `Holder: ${esc(inv.owner_id)} · token #${inv.fencing_token}` : "Available to reserve"}</span>
      </div>
      <div class="la-btn-row">
        <button type="button" class="btn btn-primary btn-xs" data-act="seat-hold" ${ui.busy ? "disabled" : ""}>Hold Seat</button>
        <button type="button" class="btn btn-solid btn-xs" data-act="seat-confirm" ${ui.busy || !ui.seatHold ? "disabled" : ""}>Confirm</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="seat-flash" ${ui.busy ? "disabled" : ""}>10-Buyer Flash Sale</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="seat-zombie" ${ui.busy ? "disabled" : ""}>Zombie GC Pause</button>
      </div>
      <div class="la-list">
        ${ui.seatLog.slice(-4).reverse().map((s) => `<div class="la-hit"><strong>${esc(s.title)}</strong><span class="la-pill ${s.tone}">${esc(s.badge)}</span><p>${esc(s.detail)}</p></div>`).join("") || '<div class="la-empty">Hold a seat or run a Flash Sale / Zombie Pause test.</div>'}
      </div>`;
  }

  /* ───────────────────────── Archetype 5B: Workflows (B11) ───────────────────────── */
  function renderCheckoutWorkflow() {
    const wf = ui.wfResult;
    return `
      <div class="la-btn-row">
        <button type="button" class="btn btn-primary btn-xs" data-act="wf-normal" ${ui.busy ? "disabled" : ""}>Run Checkout ($49)</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="wf-crash" ${ui.busy ? "disabled" : ""}>Crash After Charge</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="wf-saga" ${ui.busy ? "disabled" : ""}>Fail Shipping (Saga)</button>
      </div>
      ${wf ? `<div class="la-card-sub">
        <div class="la-meta-row">
          <strong>${esc(wf.workflow_id || "wf")}</strong>
          <span class="la-pill ${wf.external_charges > 1 ? "is-bad" : wf.status === "COMPENSATED" ? "is-warn" : "is-good"}">${esc(wf.status || "FAILED")}</span>
        </div>
        <div class="la-kpi-grid">
          <div class="la-kpi"><span>Stripe Charges</span><strong class="${wf.external_charges > 1 ? "is-bad-text" : ""}">${wf.external_charges ?? 0} × $49</strong></div>
          <div class="la-kpi"><span>Refunds</span><strong>${wf.external_refunds ?? 0}</strong></div>
          <div class="la-kpi"><span>Replayed</span><strong>${(wf.skipped_replayed || []).length}</strong></div>
        </div>
        ${(wf.compensated || []).length ? `<span class="la-sub-note">Compensated: ${esc(wf.compensated.join(" → "))}</span>` : ""}
      </div>` : '<div class="la-empty">Run checkout or trigger Crash-After-Charge to inspect Stripe side-effect safety.</div>'}`;
  }

  /* ───────────────────────── Archetype 5C: Rate Limiter (B02) ───────────────────────── */
  function renderCheckoutQuota() {
    const last = ui.rlLog[ui.rlLog.length - 1];
    return `
      <div class="la-form-row">
        <input class="la-input" data-bind="rlKey" value="${esc(ui.rlKey)}" placeholder="X-API-Key" />
        <button type="button" class="btn btn-primary btn-xs" data-act="rl-fire" ${ui.busy ? "disabled" : ""}>Fire Request</button>
      </div>
      <div class="la-btn-row">
        <button type="button" class="btn btn-quiet btn-xs" data-act="rl-race" ${ui.busy ? "disabled" : ""}>2-Gateway Race</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="rl-newkey">New API Key</button>
      </div>
      ${last ? `<div class="la-meta-row">
        <span>Remaining: <strong>${last.remaining ?? "—"}</strong></span>
        <span class="la-pill ${last.status === 200 ? "is-good" : last.status === 429 ? "is-warn" : "is-bad"}">HTTP ${last.status}${last.degraded ? " · DEGRADED" : ""}</span>
      </div>` : ""}
      <div class="la-list">
        ${ui.rlLog.slice(-5).reverse().map((x) => `<div class="la-hit"><strong>${esc(x.label)}</strong><span class="la-pill ${x.status === 200 ? "is-good" : x.status === 429 ? "is-warn" : "is-bad"}">${x.status}</span><p>rem=${x.remaining ?? "n/a"}${x.degraded ? " · fail-open" : ""}</p></div>`).join("") || '<div class="la-empty">Fire requests to test token bucket limits or crash Redis on the canvas.</div>'}`;
  }

  /* ───────────────────────── Archetype 6A: Cache Storefront (B07) ───────────────────────── */
  function renderKvCache(liveState) {
    const origin = getTable(liveState, "kv_origin")?.rows || [];
    const row = origin.find((r) => r.k === ui.kvKey);
    const l = ui.kvLast;
    return `
      <div class="la-form-row">
        <input class="la-input" data-bind="kvKey" value="${esc(ui.kvKey)}" placeholder="Cache key" />
        <button type="button" class="btn btn-primary btn-xs" data-act="kv-get" ${ui.busy ? "disabled" : ""}>GET</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="kv-stampede" ${ui.busy ? "disabled" : ""}>Stampede ×10</button>
      </div>
      <div class="la-meta-row">
        <span>Origin SQLite reads for <code>${esc(ui.kvKey)}</code>: <strong>${row?.read_count ?? 0}</strong></span>
        ${l?.cache_status ? `<span class="la-pill ${l.cache_status.startsWith("HIT") ? "is-good" : "is-warn"}">${esc(l.cache_status)}${l.shard_id ? ` · ${esc(l.shard_id)}` : ""}</span>` : ""}
      </div>
      ${l ? `<div class="la-card-sub"><code>${esc(l.key)} = ${esc(String(l.value ?? ""))}</code><span class="la-sub-note">version v${l.version ?? 1}${l.origin_reads > 1 ? ` · ⚠ ${l.origin_reads} concurrent origin reads!` : ""}</span></div>` : '<div class="la-empty">Click GET twice to watch MISS → HIT, or trigger a 10× Viral Stampede.</div>'}`;
  }

  /* ───────────────────────── Archetype 6B: Feature Flag Console (B12) ───────────────────────── */
  function renderKvFlags() {
    const l = ui.flagLast;
    return `
      <div class="la-form-row">
        <input class="la-input" data-bind="flagKey" value="${esc(ui.flagKey)}" placeholder="Flag key" />
        <select class="la-input la-narrow" data-bind="flagVal">
          <option value="ON" ${ui.flagVal === "ON" ? "selected" : ""}>ON</option>
          <option value="OFF" ${ui.flagVal === "OFF" ? "selected" : ""}>OFF</option>
        </select>
        <button type="button" class="btn btn-primary btn-xs" data-act="flag-put" ${ui.busy ? "disabled" : ""}>PUT</button>
      </div>
      <div class="la-btn-row">
        <button type="button" class="btn btn-quiet btn-xs" data-act="flag-get" data-mode="follower" ${ui.busy ? "disabled" : ""}>Read (Follower)</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="flag-get" data-mode="strong" ${ui.busy ? "disabled" : ""}>Read (Strong)</button>
        <button type="button" class="btn btn-quiet btn-xs" data-act="flag-zombie" ${ui.busy ? "disabled" : ""}>Zombie Term-1 Write</button>
      </div>
      ${l ? `<div class="la-card-sub">
        <div class="la-meta-row">
          <strong>${esc(l.key || ui.flagKey)}</strong>
          <span class="la-pill ${l.split_brain_accepted ? "is-bad" : l.error ? "is-warn" : "is-good"}">${esc(l.value ?? l.error ?? (l.split_brain_accepted ? "SPLIT-BRAIN!" : "OK"))}</span>
        </div>
        <span class="la-sub-note">${l.served_by ? `Served by ${esc(l.served_by)} · ` : ""}${l.term != null ? `term ${l.term}` : ""}${l.acks != null ? ` · acks ${l.acks}` : ""}</span>
      </div>` : '<div class="la-empty">Write a flag, crash Primary on the canvas, and read it back to test durability & term fencing.</div>'}`;
  }

  /* ───────────────────────── Archetype 6C: Dynamic Auto-CRUD (Sandbox) ───────────────────────── */
  function renderDynamicCrud(liveState) {
    const tables = getSqliteTables(liveState);
    if (!tables.length) {
      return `<div class="la-empty">No SQLite tables detected yet. Add a SQLite DB node and define a <code>CREATE TABLE</code> schema in Inspect!</div>`;
    }
    if (!ui.crudTable || !tables.some((t) => t.name === ui.crudTable)) {
      ui.crudTable = tables[0].name;
      ui.crudRows = null;
    }
    const tbl = tables.find((t) => t.name === ui.crudTable) || tables[0];
    const pkCol = tbl.columns.find((c) => c.pk);
    const editableCols = tbl.columns.filter((c) => !(c.pk && /INT/i.test(c.type)));
    const rows = ui.crudRows ?? tbl.rows ?? [];

    return `
      <div class="la-form-row">
        <select class="la-input" data-bind="crudTable">
          ${tables.map((t) => `<option value="${esc(t.name)}" ${t.name === tbl.name ? "selected" : ""}>${esc(t.name)} (${t.rowCount})</option>`).join("")}
        </select>
        <button type="button" class="btn btn-quiet btn-xs" data-act="crud-refresh" ${ui.busy ? "disabled" : ""}>GET /v1/${esc(tbl.name)}</button>
        ${ui.crudCached ? '<span class="la-pill is-good">CACHED</span>' : ""}
      </div>
      <div class="la-card-sub">
        <div class="la-crud-fields">
          ${editableCols.slice(0, 4).map((c) => `<input class="la-input" data-crud-col="${esc(c.name)}" value="${esc(ui.crudForm[c.name] ?? "")}" placeholder="${esc(c.name)} (${esc(c.type)})" />`).join("")}
        </div>
        <button type="button" class="btn btn-primary btn-xs" data-act="crud-create" ${ui.busy ? "disabled" : ""}>POST new ${esc(tbl.name)} row</button>
      </div>
      <div class="la-list">
        ${rows.slice(0, 8).map((r) => {
          const rid = pkCol ? r[pkCol.name] : Object.values(r)[0];
          const summary = Object.entries(r).slice(0, 4).map(([k, v]) => `${k}: ${v}`).join(" · ");
          return `<div class="la-hit la-hit-row">
            <div><strong>#${esc(String(rid ?? ""))}</strong><p>${esc(summary)}</p></div>
            <button type="button" class="btn btn-quiet btn-xs" data-act="crud-delete" data-id="${esc(String(rid ?? ""))}" ${ui.busy ? "disabled" : ""}>✕</button>
          </div>`;
        }).join("") || `<div class="la-empty">Table <code>${esc(tbl.name)}</code> is empty.</div>`}
      </div>`;
  }

  function renderBody(meta, liveState) {
    switch (meta.archetype) {
      case "messenger": return renderMessenger(liveState);
      case "search": return renderSearch();
      case "docs_cas": return renderDocsCas(liveState);
      case "docs_authz": return renderDocsAuthz(liveState);
      case "console_logs": return renderConsoleLogs();
      case "console_jobs": return renderConsoleJobs(liveState);
      case "console_billing": return renderConsoleBilling(liveState);
      case "checkout_seats": return renderCheckoutSeats(liveState);
      case "checkout_workflow": return renderCheckoutWorkflow();
      case "checkout_quota": return renderCheckoutQuota();
      case "kv_cache": return renderKvCache(liveState);
      case "kv_flags": return renderKvFlags();
      default: return renderDynamicCrud(liveState);
    }
  }

  function render({ force = false } = {}) {
    const levelId = getLevelId();
    if (!levelId) return;
    if (ui.levelId !== levelId) resetForLevel(levelId);
    // Avoid clobbering focused inputs during background SSE refreshes unless explicitly forced
    if (!force && container.contains(document.activeElement) && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
      return;
    }
    const meta = describeLiveApp(levelId);
    const liveState = getLiveState();
    const popUrl = `/live-app.html?workspaceId=${encodeURIComponent(getWorkspaceId())}&level=${encodeURIComponent(levelId)}`;

    container.innerHTML = `
      <div class="la-shell">
        <div class="la-chrome">
          <div class="la-chrome-dots" aria-hidden="true"><span></span><span></span><span></span></div>
          <div class="la-chrome-title"><strong>${esc(meta.appName)}</strong><span>${esc(meta.subtitle)}</span></div>
          ${standalone ? "" : `<a class="btn btn-quiet btn-xs" href="${popUrl}" target="_blank" rel="noopener" title="Open this live app in a separate browser tab pinned to your workspace">Pop out ↗</a>`}
        </div>
        <p class="la-tagline">${esc(meta.tagline)}</p>
        ${renderErrorBanner()}
        <div class="la-body">${renderBody(meta, liveState)}</div>
        ${renderCallStrip()}
      </div>`;
  }

  /* ───────────────────────── Event Delegation ───────────────────────── */

  container.addEventListener("input", (ev) => {
    const el = ev.target;
    const bind = el.getAttribute?.("data-bind");
    if (bind) ui[bind] = el.value;
    const col = el.getAttribute?.("data-crud-col");
    if (col) ui.crudForm[col] = el.value;
  });

  container.addEventListener("change", (ev) => {
    const el = ev.target;
    const bind = el.getAttribute?.("data-bind");
    if (bind) {
      ui[bind] = el.value;
      if (bind === "crudTable") {
        ui.crudRows = null;
        ui.crudForm = {};
        render({ force: true });
      }
    }
    const chk = el.getAttribute?.("data-bind-check");
    if (chk) ui[chk] = Boolean(el.checked);
  });

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest?.("[data-act]");
    if (!btn || ui.busy) return;
    const act = btn.getAttribute("data-act");

    // B04 Messenger
    if (act === "chat-send") {
      const msg = (ui.chatDraft || "Hello!").trim();
      const cid = `m_${Date.now()}`;
      ui.chatAlert = null;
      const r = await callSandbox({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: ui.chatConv, client_msg_id: cid, sender: "alice", body: msg } });
      if (r.status < 300) {
        ui.chatMessages.push({ seq: r.data.seq, body: msg });
        if (!ui.chatBobOffline) {
          ui.chatBobMessages.push({ seq: r.data.seq, body: msg });
          ui.chatBobLastSeq = r.data.seq;
        }
        ui.chatDraft = "";
        render({ force: true });
      }
      return;
    }
    if (act === "chat-dup") {
      const msg = (ui.chatDraft || "Retry test!").trim();
      const cid = `m_flaky_${Date.now()}`;
      await callSandbox({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: ui.chatConv, client_msg_id: cid, sender: "alice", body: msg } });
      const r2 = await callSandbox({ method: "POST", path: "/v1/chat/messages", body: { conversation_id: ui.chatConv, client_msg_id: cid, sender: "alice", body: msg } });
      ui.chatAlert = r2.data?.deduplicated
        ? { tone: "is-good", text: "Flaky retry deduplicated — Bob only saw 1 message!" }
        : { tone: "is-warn", text: "Duplicate message stored twice! Enable idempotencyEnabled on Chat Service." };
      render({ force: true });
      return;
    }
    if (act === "chat-toggle-bob") {
      if (!ui.chatBobOffline) {
        ui.chatBobOffline = true;
        const rows = (getTable(getLiveState(), "messages")?.rows || []).filter((r) => r.conversation_id === ui.chatConv);
        ui.chatBobMessages = [...rows];
        ui.chatBobLastSeq = rows.length ? rows[rows.length - 1].seq : 0;
        ui.chatAlert = { tone: "is-info", text: "Bob is offline. Send a message as Alice, then reconnect Bob!" };
        render({ force: true });
      } else {
        const r = await callSandbox({
          method: "GET",
          path: "/v1/chat/sync",
          query: { conversation_id: ui.chatConv, after_seq: String(ui.chatBobLastSeq), reconnect: "true" },
        });
        ui.chatBobOffline = false;
        if (r.data?.gap_missed) {
          ui.chatAlert = { tone: "is-bad", text: "Bob reconnected without Gap Catch-up — missed messages were lost!" };
        } else {
          const missed = r.data?.messages || [];
          ui.chatAlert = { tone: "is-good", text: `Bob reconnected and synced ${missed.length} missed message(s) from SQLite!` };
        }
        render({ force: true });
      }
      return;
    }

    // B03 Search
    if (act === "search-chip") {
      ui.searchQuery = btn.getAttribute("data-q") || "raft";
    }
    if (act === "search-go" || act === "search-chip") {
      const r = await callSandbox({ method: "GET", path: "/v1/search", query: { q: ui.searchQuery || "raft", k: "5" } });
      ui.searchRes = r.data;
      render({ force: true });
      return;
    }
    if (act === "search-toggle-pub") {
      ui.pubOpen = !ui.pubOpen;
      render({ force: true });
      return;
    }
    if (act === "search-publish") {
      const id = `doc_${Date.now().toString(36)}`;
      await callSandbox({ method: "PUT", path: "/v1/documents", body: { doc_id: id, title: ui.pubTitle || "Untitled", body: ui.pubBody || "" } });
      ui.pubOpen = false;
      ui.searchQuery = (ui.pubTitle || "zanzibar").split(/\s+/)[0].toLowerCase();
      const r = await callSandbox({ method: "GET", path: "/v1/search", query: { q: ui.searchQuery, k: "5" } });
      ui.searchRes = r.data;
      render({ force: true });
      return;
    }

    // B05 Pastebin
    if (act === "doc-save-alice" || act === "doc-save-bob") {
      const isAlice = act === "doc-save-alice";
      const r = await callSandbox({
        method: "POST",
        path: "/v1/docs/versions",
        body: {
          doc_id: ui.docId,
          expected_version: isAlice ? ui.docAliceVer : ui.docBobVer,
          content: isAlice ? ui.docAliceText : ui.docBobText,
          commit_message: isAlice ? "Alice edit" : "Bob edit",
        },
      });
      ui.docLastRes = r.data;
      if (r.status < 300 && r.data?.version) {
        if (isAlice) ui.docAliceVer = r.data.version;
        else ui.docBobVer = r.data.version;
      }
      render({ force: true });
      return;
    }
    if (act === "doc-big") {
      const r = await callSandbox({
        method: "POST",
        path: "/v1/docs/versions",
        body: { doc_id: ui.docId, content: "LARGE_RFC_500KB_PAYLOAD", simulated_bytes: 512000, commit_message: "Paste 500KB RFC" },
      });
      ui.docLastRes = r.data;
      if (r.status < 300 && r.data?.version) ui.docAliceVer = r.data.version;
      render({ force: true });
      return;
    }
    if (act === "doc-fetch") {
      const r = await callSandbox({ method: "GET", path: "/v1/docs", query: { doc_id: ui.docId } });
      ui.docLastRes = r.data;
      if (r.status === 200 && r.data?.version) {
        ui.docAliceVer = r.data.version;
        ui.docBobVer = r.data.version;
        if (r.data.content) ui.docAliceText = r.data.content;
      }
      render({ force: true });
      return;
    }

    // B10 AuthZ
    if (act === "authz-check") {
      const r = await callSandbox({ method: "POST", path: "/v1/authz/check", body: { subject: "user:alice", object: "doc:secret" } });
      ui.authzCheck = r.data;
      render({ force: true });
      return;
    }
    if (act === "authz-search") {
      const r = await callSandbox({ method: "POST", path: "/v1/authz/search", body: { subject: "user:alice" } });
      ui.authzSearch = r.data;
      render({ force: true });
      return;
    }
    if (act === "authz-revoke") {
      const r = await callSandbox({ method: "POST", path: "/v1/authz/revoke", body: { object: "team:eng", relation: "member", subject: "user:alice" } });
      if (r.status === 200) ui.authzRevoked = true;
      render({ force: true });
      return;
    }

    // B06 CI Logs
    if (act === "logs-start" || act === "logs-drop" || act === "logs-cancel") {
      const runId = `run_${Date.now().toString(36)}`;
      ui.logRunId = runId;
      const simOptions =
        act === "logs-drop"
          ? { dropFromChunk: 5, dropToChunk: 10 }
          : act === "logs-cancel"
          ? { cancelAtChunk: 4 }
          : null;
      const r = await callSandbox({ method: "POST", path: "/v1/runs", body: { run_id: runId, total_chunks: 10 }, simOptions });
      if (r.status >= 400) return;
      const lines = [];
      for (const s of r.data.received_live || []) lines.push({ text: `[${runId}] chunk ${s}/10 · ok` });
      if (act === "logs-drop") {
        lines.push({ text: "--- Wi-Fi dropped at chunk 4 — reconnecting with Last-Event-ID: 4 ---", cls: "is-warn" });
        const res = await callSandbox({
          method: "GET",
          path: `/v1/runs/${runId}/stream`,
          headers: { "Last-Event-ID": "4" },
          query: { run_id: runId },
        });
        if (res.data?.lost_chunks || !res.data?.replayed_count) {
          lines.push({ text: "⚠ Chunks 5..10 permanently lost! Wire Redis Stream + Last-Event-ID.", cls: "is-bad" });
          ui.logMeta = { lost: true, badge: "GAP LOST (6 chunks)" };
        } else {
          for (const c of res.data.chunks || []) lines.push({ text: `↻ replayed #${c.seq || c.data?.seq}: ${c.line || c.data?.line || "ok"}`, cls: "is-good" });
          ui.logMeta = { lost: false, badge: `RESUMED (${res.data.replayed_count} replayed)` };
        }
      } else if (act === "logs-cancel") {
        ui.logMeta = r.data.cancelled
          ? { cancelled: true, badge: `ABORTED AT #${r.data.emitted_chunks}/10` }
          : { lost: true, badge: `IGNORED CANCEL (${r.data.emitted_chunks}/10 burned)` };
      } else {
        ui.logMeta = { badge: `SUCCEEDED (${r.data.emitted_chunks} chunks)` };
      }
      ui.logLines = lines;
      render({ force: true });
      return;
    }

    // B01 Jobs
    if (act === "job-submit") {
      await callSandbox({
        method: "POST",
        path: "/v1/jobs",
        body: { job_id: `job_${Date.now().toString(36)}`, tenant_id: ui.jobTenant, type: ui.jobType, poison: ui.jobPoison },
      });
      return;
    }
    if (act === "job-flood") {
      const ts = Date.now().toString(36);
      for (let i = 1; i <= 4; i++) {
        await callSandbox({ method: "POST", path: "/v1/jobs", body: { job_id: `whale_${ts}_${i}`, tenant_id: "team_whale", type: "encode" } });
      }
      await callSandbox({ method: "POST", path: "/v1/jobs", body: { job_id: `small_${ts}_1`, tenant_id: "team_small", type: "resize" } });
      return;
    }

    // B09 Billing
    if (act === "bill-emit") {
      await callSandbox({ method: "POST", path: "/v1/usage", body: { event_id: `usage:${Date.now()}:v1`, org_id: ui.billOrg, tokens: 1000, cost_cents: 10 } });
      return;
    }
    if (act === "bill-retry") {
      const eid = `usage:retry_${Date.now()}:v1`;
      for (let i = 0; i < 3; i++) {
        await callSandbox({ method: "POST", path: "/v1/usage", body: { event_id: eid, org_id: ui.billOrg, tokens: 1000, cost_cents: 10 } });
      }
      return;
    }
    if (act === "bill-seal") {
      await callSandbox({ method: "POST", path: "/v1/invoices/seal", body: { org_id: ui.billOrg } });
      return;
    }
    if (act === "bill-late") {
      await callSandbox({ method: "POST", path: "/v1/usage", body: { event_id: `usage:late_${Date.now()}:v1`, org_id: ui.billOrg, tokens: 500, cost_cents: 20, late_after_cutoff: true } });
      return;
    }

    // B08 Reservations
    if (act === "seat-hold") {
      const r = await callSandbox({ method: "POST", path: "/v1/holds", body: { item_id: ui.seatItem, owner_id: `buyer_${Date.now().toString(36).slice(-3)}` } });
      if (r.status === 201) ui.seatHold = r.data;
      ui.seatLog.push({ title: "Hold request", badge: `HTTP ${r.status}`, tone: r.status === 201 ? "is-good" : "is-warn", detail: r.data.hold_id ? `Acquired ${r.data.hold_id} (token #${r.data.fencing_token})` : r.data.error || "Rejected" });
      render({ force: true });
      return;
    }
    if (act === "seat-confirm" && ui.seatHold) {
      const r = await callSandbox({
        method: "POST",
        path: `/v1/holds/${ui.seatHold.hold_id}/confirm`,
        headers: { "X-Fencing-Token": String(ui.seatHold.fencing_token ?? "") },
        body: { hold_id: ui.seatHold.hold_id, fencing_token: ui.seatHold.fencing_token },
      });
      ui.seatLog.push({ title: "Confirm payment", badge: `HTTP ${r.status}`, tone: r.status === 200 ? "is-good" : "is-bad", detail: r.data.deduplicated ? "Idempotent 200 (0 double charge)" : r.data.error || `Confirmed ${ui.seatItem}` });
      render({ force: true });
      return;
    }
    if (act === "seat-flash") {
      let winners = 0;
      let shed = 0;
      for (let i = 1; i <= 6; i++) {
        const r = await callSandbox({ method: "POST", path: "/v1/holds", body: { item_id: ui.seatItem, owner_id: `flash_${i}` }, simOptions: { flashSaleRank: i } });
        if (r.status === 201) winners++;
        if (r.data?.shedAtEdge) shed++;
      }
      ui.seatLog.push({ title: "Flash Sale (×6)", badge: `${winners} win · ${shed} shed`, tone: shed > 0 ? "is-good" : "is-warn", detail: shed > 0 ? "Waiting Room shielded SQLite at the edge!" : "All 6 buyers slammed SQLite directly!" });
      render({ force: true });
      return;
    }
    if (act === "seat-zombie") {
      const item = `seat_${Date.now().toString(36).slice(-3)}`;
      ui.seatItem = item;
      const hA = await callSandbox({ method: "POST", path: "/v1/holds", body: { item_id: item, owner_id: "holder_A" } });
      await callSandbox({ method: "POST", path: "/v1/holds", body: { item_id: item, owner_id: "holder_B", expire_previous: true } });
      const z = await callSandbox({
        method: "POST",
        path: `/v1/holds/${hA.data.hold_id}/confirm`,
        headers: { "X-Fencing-Token": String(hA.data.fencing_token ?? "") },
        body: { hold_id: hA.data.hold_id, fencing_token: hA.data.fencing_token },
      });
      ui.seatLog.push({ title: "Zombie Holder A", badge: z.status === 409 ? "409 FENCED" : "OVERWROTE B!", tone: z.status === 409 ? "is-good" : "is-bad", detail: z.status === 409 ? "SQLite rejected stale fencing token!" : "Paused Holder A corrupted Holder B's seat!" });
      render({ force: true });
      return;
    }

    // B11 Workflows
    if (act === "wf-normal" || act === "wf-crash" || act === "wf-saga") {
      const simOptions = act === "wf-crash" ? { crashAfterSideEffectStep: "charge_card" } : act === "wf-saga" ? { failStep: "ship_order" } : null;
      const r = await callSandbox({ method: "POST", path: "/v1/workflows", body: { workflow_id: `wf_${Date.now().toString(36)}` }, simOptions });
      ui.wfResult = r.data;
      render({ force: true });
      return;
    }

    // B02 Rate Limiter
    if (act === "rl-newkey") {
      ui.rlKey = `key_${Date.now().toString(36).slice(-4)}`;
      ui.rlLog = [];
      render({ force: true });
      return;
    }
    if (act === "rl-fire") {
      const r = await callSandbox({ method: "POST", path: "/v1/check", headers: { "X-API-Key": ui.rlKey }, body: { cost: Number(ui.rlCost || 1) } });
      ui.rlLog.push({ label: ui.rlKey, status: r.status, remaining: r.data.remaining, degraded: r.data.degraded });
      render({ force: true });
      return;
    }
    if (act === "rl-race") {
      const key = `race_${Date.now().toString(36).slice(-3)}`;
      const r1 = await callSandbox({ method: "POST", path: "/v1/check", headers: { "X-API-Key": key }, body: { cost: 1 }, simOptions: { concurrentRaceSnapshot: 1 } });
      const r2 = await callSandbox({ method: "POST", path: "/v1/check", headers: { "X-API-Key": key }, body: { cost: 1 }, simOptions: { concurrentRaceSnapshot: 1 } });
      ui.rlLog.push({ label: `${key} (GW A)`, status: r1.status, remaining: r1.data.remaining, degraded: r1.data.degraded });
      ui.rlLog.push({ label: `${key} (GW B)`, status: r2.status, remaining: r2.data.remaining, degraded: r2.data.degraded });
      render({ force: true });
      return;
    }

    // B07 Cache
    if (act === "kv-get" || act === "kv-stampede") {
      const r = await callSandbox({
        method: "GET",
        path: `/v1/kv/${encodeURIComponent(ui.kvKey || "hotkey_viral")}`,
        simOptions: act === "kv-stampede" ? { concurrentStampede: 10 } : null,
      });
      ui.kvLast = r.data;
      render({ force: true });
      return;
    }

    // B12 Flags
    if (act === "flag-put") {
      const r = await callSandbox({ method: "PUT", path: `/v1/kv/${encodeURIComponent(ui.flagKey)}`, body: { key: ui.flagKey, value: ui.flagVal } });
      ui.flagLast = r.data;
      render({ force: true });
      return;
    }
    if (act === "flag-get") {
      const mode = btn.getAttribute("data-mode") || "follower";
      const r = await callSandbox({ method: "GET", path: `/v1/kv/${encodeURIComponent(ui.flagKey)}`, query: { mode } });
      ui.flagLast = r.data;
      render({ force: true });
      return;
    }
    if (act === "flag-zombie") {
      const r = await callSandbox({
        method: "PUT",
        path: `/v1/kv/${encodeURIComponent(ui.flagKey)}`,
        body: { key: ui.flagKey, value: "STALE_ZOMBIE", term: 1 },
        simOptions: { zombieLeaderWrite: true },
      });
      ui.flagLast = r.data;
      render({ force: true });
      return;
    }

    // Sandbox Dynamic CRUD
    if (act === "crud-refresh" && ui.crudTable) {
      const r = await callSandbox({ method: "GET", path: `/v1/${encodeURIComponent(ui.crudTable)}` });
      if (r.status === 200) {
        ui.crudRows = r.data.rows || [];
        ui.crudCached = Boolean(r.data.cached);
      }
      render({ force: true });
      return;
    }
    if (act === "crud-create" && ui.crudTable) {
      const payload = {};
      for (const [k, v] of Object.entries(ui.crudForm)) if (v !== "") payload[k] = v;
      const r = await callSandbox({ method: "POST", path: `/v1/${encodeURIComponent(ui.crudTable)}`, body: payload });
      if (r.status === 201) {
        ui.crudForm = {};
        const g = await callSandbox({ method: "GET", path: `/v1/${encodeURIComponent(ui.crudTable)}` });
        if (g.status === 200) {
          ui.crudRows = g.data.rows || [];
          ui.crudCached = Boolean(g.data.cached);
        }
      }
      render({ force: true });
      return;
    }
    if (act === "crud-delete" && ui.crudTable) {
      const rid = btn.getAttribute("data-id");
      await callSandbox({ method: "DELETE", path: `/v1/${encodeURIComponent(ui.crudTable)}/${encodeURIComponent(rid)}` });
      const g = await callSandbox({ method: "GET", path: `/v1/${encodeURIComponent(ui.crudTable)}` });
      if (g.status === 200) {
        ui.crudRows = g.data.rows || [];
        ui.crudCached = Boolean(g.data.cached);
      }
      render({ force: true });
      return;
    }
  });

  return {
    render,
    onLiveStateUpdate() {
      // Refresh non-destructively when live SQLite/cache state updates
      render({ force: false });
    },
    reset: resetForLevel,
  };
}

import { NODE_TYPE_MAP, INK_COLORS, DEFAULT_INK } from "./canvas.js";
import { hasLevelSchema } from "./closedbook.js";
import { esc, highlightSql } from "./util.js";
import { icon } from "./icons.js";
import { buildNodePipeline } from "./learn.js";

/**
 * Config field schemas per node type — every control modifies REAL runtime behavior.
 * `key` is the exact runtime config name (shown in monospace), `hint` is the systems trade-off.
 */
const CONFIG_FIELDS = {
  client: [
    { key: "sendIdempotencyKey", label: "Send Idempotency-Key", type: "bool", hint: "Lets the server recognise a retry; costs one header and server-side dedup state." },
    { key: "reconnectWithLastEventId", label: "Resume with Last-Event-ID", type: "bool", hint: "Reconnects ask for only what was missed instead of restarting the stream." },
    { key: "gapCatchupOnReconnect", label: "Gap catch-up on reconnect", type: "bool", hint: "Pull missed messages from the store after a disconnect; one extra read per reconnect." },
    { key: "passMinRevisionZookie", label: "Pass AuthZ zookie", type: "bool", hint: "Sends the revision the client last saw so stale permission caches are rejected." },
    { key: "readMode", label: "KV read consistency", type: "select", options: ["follower", "strong"], hint: "Follower reads are fast but may lag; strong reads confirm the latest commit first." },
  ],
  gateway: [
    { key: "rateLimitEnabled", label: "Rate limiting", type: "bool", hint: "Rejects excess traffic at the edge before it reaches your services." },
    { key: "rateLimitMode", label: "Limiter algorithm", type: "select", options: ["none", "naive_check_act", "atomic_token_bucket", "local_batch_lease"], hint: "Check-then-act races across gateways; atomic scripts are exact; local leases trade accuracy for speed." },
    { key: "limitPerWindow", label: "Quota per window", type: "number", hint: "Requests allowed per client per window before 429." },
    { key: "failPolicy", label: "Store outage policy", type: "select", options: ["error", "fail_open", "fail_closed"], hint: "Limiter store down: let traffic through (availability) or block it (protection)?" },
    { key: "waitingRoomEnabled", label: "Virtual waiting room", type: "bool", hint: "Sheds flash-sale load at the edge so the database only sees what it can serve." },
    { key: "waitingRoomCapacity", label: "Waiting room admit cap", type: "number", hint: "How many concurrent requests are admitted past the edge." },
    { key: "routingStrategy", label: "Routing strategy", type: "select", options: ["round_robin", "consistent_hash", "consistent_hash_bounded", "sticky_session"], hint: "Round-robin spreads load; consistent hashing keeps keys on the same shard when nodes change." },
    { key: "streamingMode", label: "SSE streaming mode", type: "select", options: ["proxy", "pubsub", "resumable_stream"], hint: "Plain proxying loses chunks on disconnect; a resumable stream can replay them." },
  ],
  service: [
    {
      key: "role",
      label: "Service runtime role",
      type: "select",
      options: ["generic_rest", "job_api", "rate_limit_api", "search_coordinator", "chat_server", "pastebin_api", "log_api", "cache_proxy", "reservation_api", "metering_api", "authz_api", "workflow_api", "kv_coordinator"],
      optionLabels: "service-role",
      hint: "Which toy service this box actually runs. Changes the settings below.",
    },
    { key: "idempotencyEnabled", label: "Idempotency / dedup", type: "bool", hint: "Retries return the first result instead of writing twice; needs a dedup key lookup." },
    { key: "singleflightEnabled", label: "Singleflight", type: "bool", hint: "Coalesces concurrent misses for one key into a single origin read." },
    { key: "hedgedRequestsEnabled", label: "Hedged requests", type: "bool", hint: "Races a replica against a slow shard: better tail latency for a little extra load." },
    { key: "allowPartialResults", label: "Allow partial results", type: "bool", hint: "Answer with what the healthy shards have instead of failing the whole query." },
    { key: "inlineThresholdBytes", label: "Inline vs blob threshold", type: "number", hint: "Payloads above this many bytes go to object storage; the row keeps a pointer." },
    { key: "optimisticCasEnabled", label: "Optimistic CAS", type: "bool", hint: "Rejects a save whose expected_version is stale instead of overwriting silently." },
    { key: "fencingTokensEnabled", label: "Issue fencing tokens", type: "bool", hint: "Every lock grant gets a bigger number so a zombie holder can be told apart." },
    { key: "immutableInvoiceLedger", label: "Immutable invoice ledger", type: "bool", hint: "Sealed invoices never change; late usage is recorded as an adjustment." },
    { key: "authzEnforcement", label: "AuthZ mode", type: "select", options: ["cached_no_watermark", "zookie_watermark"], hint: "A bare cache can serve revoked access; a watermark refuses answers older than the revoke." },
    { key: "authzFailClosed", label: "AuthZ fail-closed", type: "bool", hint: "Policy store down: deny everything rather than risk leaking access." },
    { key: "sagaCompensationEnabled", label: "Saga compensation", type: "bool", hint: "On permanent failure, undo completed steps in reverse order." },
    { key: "quorumWrite", label: "Majority quorum writes", type: "bool", hint: "Ack only after a majority has the write: slower, but survives losing the primary." },
    { key: "termFencingEnabled", label: "Leader term fencing", type: "bool", hint: "Rejects writes stamped with an old leader term (prevents split-brain)." },
    { key: "routingStrategy", label: "Cache shard strategy", type: "select", options: ["round_robin", "consistent_hash", "consistent_hash_bounded"], hint: "How keys map to shards; decides how many keys move when a shard dies." },
  ],
  database: [
    { key: "role", label: "SQLite node role", type: "select", options: ["primary", "replica"], hint: "Primaries take writes; replicas follow and can be promoted." },
    { key: "fencingEnforced", label: "Enforce fencing token", type: "bool", hint: "Rejects writes carrying a token lower than the highest one already seen." },
    { key: "uniqueDedupIndex", label: "UNIQUE dedup index", type: "bool", hint: "Lets the database itself refuse duplicate events — the last line of defence." },
    { key: "syncReplication", label: "Synchronous replication", type: "bool", hint: "Replica confirms before the ack: no lost writes on failover, slower commits." },
    { key: "replicationLagMs", label: "Replication lag (ms)", type: "number", hint: "How far this replica trails the primary on async replication." },
  ],
  authz: [
    { key: "watermarkEnabled", label: "Revision watermark", type: "bool", hint: "Tags every answer with a revision so stale caches can be detected." },
    { key: "zeroReindexAcl", label: "Query-time search ACL", type: "bool", hint: "Filters search hits against live tuples: revokes apply instantly, no re-index." },
  ],
  cache: [
    { key: "mode", label: "Redis / cache mode", type: "select", options: ["kv_cache", "redis_lua_limiter", "redis_stream", "l1_microcache", "pubsub_broker"], hint: "What this Redis is used for: plain KV, atomic limiter scripts, a replayable stream, or a tiny L1." },
    { key: "ttlSeconds", label: "Default TTL (sec)", type: "number", hint: "Longer TTL = fewer origin reads but staler data." },
  ],
  queue: [
    { key: "mode", label: "Scheduling mode", type: "select", options: ["fifo", "fair_tenant_queue", "partitioned_log"], hint: "FIFO lets one tenant starve the rest; fair queues round-robin across tenants." },
    { key: "leaseTimeoutMs", label: "Lease visibility timeout", type: "number", hint: "How long a worker may hold a job before it is re-delivered. 0 = a crashed worker strands the job." },
    { key: "maxAttempts", label: "Max attempts before DLQ", type: "number", hint: "Retries allowed before a job is considered poison." },
    { key: "dlqEnabled", label: "Dead-letter queue", type: "bool", hint: "Parks poison jobs for inspection instead of retrying them forever." },
    { key: "dedupWindowEnabled", label: "Ingest dedup window", type: "bool", hint: "Drops duplicate deliveries seen within a recent window." },
  ],
  storage: [
    { key: "contentAddressed", label: "Content-addressed (SHA-256)", type: "bool", hint: "Identical bytes become one object: free dedup, at the cost of hashing on write." },
    { key: "uploadFirstPresigned", label: "Upload-first presigned flow", type: "bool", hint: "Clients upload straight to storage so big bodies skip your API." },
  ],
  worker: [
    { key: "role", label: "Worker role", type: "select", options: ["job_worker", "search_shard", "log_runner", "workflow_worker", "side_effect_external"], hint: "Which kind of work this process performs." },
    { key: "shardId", label: "Logical shard ID", type: "text", hint: "Two workers with the same shard ID are replicas of each other (e.g. shard_b)." },
    { key: "heartbeatEnabled", label: "Lease heartbeats", type: "bool", hint: "Keeps a long job's lease alive while healthy; silence tells the queue to re-deliver." },
    { key: "activeCancelCheck", label: "Active cancel polling", type: "bool", hint: "Checks a cancel flag between chunks so cancelled work stops burning compute." },
    { key: "stepCheckpointEnabled", label: "Durable step checkpoints", type: "bool", hint: "Persists each finished step so a restart resumes instead of replaying." },
    { key: "externalIdempotencyEnabled", label: "External idempotency key", type: "bool", hint: "Stamps side effects with a stable key so a retried charge is not a double charge." },
  ],
};

/** Human-readable names for the `role` values of a service (the stored value stays the runtime key). */
export const SERVICE_ROLE_LABELS = {
  generic_rest: "Generic REST (Auto-SQLite)",
  job_api: "Job Scheduler API",
  rate_limit_api: "Rate Limiter API",
  search_coordinator: "Search Coordinator",
  chat_server: "Chat Server",
  pastebin_api: "Versioned Pastebin API",
  log_api: "Live Log Streamer API",
  cache_proxy: "Cache Proxy",
  reservation_api: "Reservation API",
  metering_api: "Metering Ingest API",
  authz_api: "AuthZ API",
  workflow_api: "Durable Workflow Engine",
  kv_coordinator: "Replicated KV Coordinator",
};

const ROLE_FIELDS = {
  job_api: ["role", "idempotencyEnabled"],
  rate_limit_api: ["role"],
  search_coordinator: ["role", "hedgedRequestsEnabled", "allowPartialResults"],
  chat_server: ["role", "idempotencyEnabled"],
  pastebin_api: ["role", "inlineThresholdBytes", "optimisticCasEnabled"],
  log_api: ["role"],
  cache_proxy: ["role", "singleflightEnabled", "routingStrategy"],
  reservation_api: ["role", "idempotencyEnabled", "fencingTokensEnabled"],
  metering_api: ["role", "idempotencyEnabled", "immutableInvoiceLedger"],
  authz_api: ["role", "authzEnforcement", "authzFailClosed"],
  workflow_api: ["role", "sagaCompensationEnabled"],
  kv_coordinator: ["role", "quorumWrite", "termFencingEnabled"],
  generic_rest: ["role", "idempotencyEnabled"],
};

export function renderConfigFields(node) {
  const fields = CONFIG_FIELDS[node.type] || [];
  const role = node.config?.role;
  const filtered = node.type === "service" && role && ROLE_FIELDS[role] ? fields.filter((f) => ROLE_FIELDS[role].includes(f.key)) : fields;
  if (!filtered.length) return `<p class="muted-note">No runtime settings for this component.</p>`;

  return filtered
    .map((f) => {
      const val = node.config?.[f.key];
      const meta = `<span class="cfg-text"><span class="cfg-label">${esc(f.label)}</span><code class="cfg-key">${esc(f.key)}</code><span class="cfg-hint">${esc(f.hint || "")}</span></span>`;
      const id = `cfg-${esc(f.key)}`;
      if (f.type === "bool") {
        return `<label class="cfg-row" for="${id}" data-cfg-row="${esc(f.key)}">${meta}
          <span class="switch"><input type="checkbox" id="${id}" data-cfg-key="${esc(f.key)}" data-cfg-type="bool" ${val ? "checked" : ""} /><span class="switch-track"></span></span></label>`;
      }
      let control;
      if (f.type === "select") {
        const opts = [...(val != null && !f.options.includes(val) ? [val] : []), ...f.options];
        control = `<select class="field-select cfg-control" id="${id}" data-cfg-key="${esc(f.key)}" data-cfg-type="select">${val == null ? `<option value="" selected disabled>—</option>` : ""}${opts
          .map((o) => `<option value="${esc(o)}" ${o === val ? "selected" : ""}>${esc((f.optionLabels && SERVICE_ROLE_LABELS[o]) || o)}</option>`)
          .join("")}</select>`;
      } else if (f.type === "number") {
        control = `<input type="number" class="field-input cfg-control cfg-num" id="${id}" data-cfg-key="${esc(f.key)}" data-cfg-type="number" value="${esc(val ?? "")}" placeholder="0" />`;
      } else {
        control = `<input type="text" class="field-input cfg-control" id="${id}" data-cfg-key="${esc(f.key)}" data-cfg-type="text" value="${esc(val ?? "")}" />`;
      }
      return `<div class="cfg-row is-stacked" data-cfg-row="${esc(f.key)}"><label for="${id}">${meta}</label>${control}</div>`;
    })
    .join("");
}

// ---------------------------------------------------------------- live regions

/** Columns that carry the lesson: always shown first so they never hide behind a horizontal scroll. */
export const PRIORITY_COLUMNS = ["id", "status", "attempts", "lease_owner", "fencing_token", "version", "storage_mode", "total_cost_cents", "allowed"];

export function prioritizeColumns(columns) {
  const rank = (c) => {
    const i = PRIORITY_COLUMNS.indexOf(String(c.name).toLowerCase());
    return i < 0 ? PRIORITY_COLUMNS.length : i;
  };
  return columns.map((c, i) => ({ c, i })).sort((p, q) => rank(p.c) - rank(q.c) || p.i - q.i).map((x) => x.c);
}

const rowMemo = { stateRef: null, prev: new Map(), fresh: new Map() };

/** Forget every remembered row (level switch / reset): the next snapshot starts with nothing "new". */
export function resetInspectorMemo() {
  rowMemo.stateRef = null;
  rowMemo.prev = new Map();
  rowMemo.fresh = new Map();
}

/** Identity of a row: its primary key when the table has one, else the whole row. */
function rowKeyOf(columns, row) {
  const pks = columns.filter((c) => c.pk);
  return pks.length ? pks.map((c) => String(row[c.name])).join("\u0001") : JSON.stringify(row);
}

/** Work out which rows are new — and which individual cells changed — since the previous snapshot. */
function trackFreshRows(liveState) {
  if (!liveState || liveState === rowMemo.stateRef) return;
  rowMemo.stateRef = liveState;
  const fresh = new Map();
  for (const [nodeId, entry] of Object.entries(liveState.nodes || {})) {
    for (const t of entry.sqlite?.tables || []) {
      const k = `${nodeId}|${t.name}`;
      const now = new Map(t.rows.map((r) => [rowKeyOf(t.columns, r), r]));
      const prev = rowMemo.prev.get(k);
      const info = { newKeys: new Set(), changed: new Map() };
      if (prev) {
        for (const [key, row] of now) {
          const before = prev.get(key);
          if (!before) info.newKeys.add(key);
          else {
            const cols = t.columns.filter((c) => before[c.name] !== row[c.name]).map((c) => c.name);
            if (cols.length) info.changed.set(key, new Set(cols));
          }
        }
      }
      fresh.set(k, info);
      rowMemo.prev.set(k, now);
    }
  }
  rowMemo.fresh = fresh;
}

function rowsTable(columns, rows, { fresh = null, emptyText = "0 rows", prioritize = true } = {}) {
  const cols = prioritize ? prioritizeColumns(columns) : columns;
  const head = cols.map((c) => `<th>${esc(c.name)}${c.pk ? `<span class="pk-tag">PK</span>` : ""}${c.type ? `<span class="col-type">${esc(String(c.type).toLowerCase())}</span>` : ""}</th>`).join("");
  const body = rows.length
    ? rows
        .map((r) => {
          const key = fresh ? rowKeyOf(columns, r) : null;
          const isNew = fresh?.newKeys.has(key);
          const changed = fresh?.changed.get(key);
          return `<tr class="${isNew ? "is-new" : changed ? "is-updated" : ""}">${cols
            .map((c) => {
              const v = r[c.name];
              const cls = [v === null ? "is-null" : typeof v === "number" ? "is-num" : "", changed?.has(c.name) ? "is-changed" : ""].filter(Boolean).join(" ");
              return `<td title="${esc(v)}" class="${cls}">${esc(v === null ? "NULL" : v)}</td>`;
            })
            .join("")}</tr>`;
        })
        .join("")
    : `<tr><td class="is-empty" colspan="${Math.max(1, cols.length)}">${esc(emptyText)}</td></tr>`;
  return `<div class="sql-table-wrap"><div class="sql-table-scroll"><table class="data-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div></div>`;
}

/** `+N cols →` lives in the table card's header (beside the row count), never on top of a column name. */
const COLS_CUE_HTML = `<button type="button" class="cols-cue" hidden title="Scroll to the next columns"></button>`;

/** Subtle right-edge fade on the scroller + a real `+N cols →` button in the card header. */
function decorateScrollers(root) {
  root.querySelectorAll(".sql-table-card").forEach((card) => {
    const wrap = card.querySelector(".sql-table-wrap");
    const sc = card.querySelector(".sql-table-scroll");
    const cue = card.querySelector(".cols-cue");
    if (!wrap || !sc || !cue) return;
    const update = () => {
      const edge = sc.scrollLeft + sc.clientWidth;
      const more = sc.clientWidth > 0 && edge < sc.scrollWidth - 2;
      const hidden = more ? [...sc.querySelectorAll("th")].filter((th) => th.offsetLeft + th.offsetWidth > edge + 2).length : 0;
      wrap.classList.toggle("can-scroll-right", more);
      // The fade starts below the sticky header row, so a column name is never dimmed or clipped.
      const headH = sc.querySelector("thead")?.offsetHeight || 0;
      if (headH) wrap.style.setProperty("--th-h", `${headH}px`);
      cue.hidden = !hidden;
      cue.textContent = hidden ? `+${hidden} col${hidden === 1 ? "" : "s"} →` : "";
      cue.setAttribute("aria-label", hidden ? `Scroll right: ${hidden} more column${hidden === 1 ? "" : "s"}` : "");
    };
    if (!sc.dataset.cueBound) {
      sc.dataset.cueBound = "1";
      sc.addEventListener("scroll", update, { passive: true });
      cue.addEventListener("click", () => sc.scrollBy({ left: Math.max(140, sc.clientWidth * 0.7), behavior: "smooth" }));
    }
    update();
  });
}

function tablesHtml(node, snap) {
  const tables = snap?.tables || [];
  const err = snap?.schemaError ? `<div class="inline-error">SQL error: ${esc(snap.schemaError)}</div>` : "";
  if (!tables.length) return `${err}<div class="empty-box">No tables yet. Write a CREATE TABLE statement below and press Apply Schema.</div>`;
  return (
    err +
    tables
      .map((t) => {
        const fresh = rowMemo.fresh.get(`${node.id}|${t.name}`);
        const newCount = fresh?.newKeys.size || 0;
        const updCount = fresh?.changed.size || 0;
        return `<div class="sql-table-card">
          <div class="sql-table-head"><span class="sql-table-name">${esc(t.name)}</span>
            <span class="sql-table-meta">${newCount ? `<span class="new-pill">+${newCount} new</span>` : ""}${updCount ? `<span class="new-pill is-upd">${updCount} updated</span>` : ""}${t.rowCount} row${t.rowCount === 1 ? "" : "s"}${COLS_CUE_HTML}</span></div>
          ${rowsTable(t.columns, t.rows, { fresh, emptyText: "0 rows yet — send a request" })}
        </div>`;
      })
      .join("")
  );
}

/**
 * Honest status label for one Recent-SQL entry. A READ reports rows *returned* (neutral);
 * only WRITE / EXEC report rows *changed*. Returns null when there is nothing to say.
 */
export function sqlLogStatus(entry) {
  const e = entry || {};
  if (e.status && e.status !== "ok") return { text: String(e.status), tone: "bad" };
  const n = Number(e.changes || 0);
  const rows = `${n} row${n === 1 ? "" : "s"}`;
  if (e.kind === "READ") return { text: `${rows} returned`, tone: "info" };
  if (e.kind === "WRITE") return { text: `${rows} changed`, tone: n > 0 ? "ok" : "info" };
  if (e.kind === "EXEC" && n > 0) return { text: `${rows} changed`, tone: "ok" };
  return null;
}

function recentSqlHtml(snap) {
  const log = (snap?.recentSql || []).slice(-8).reverse();
  if (!log.length) return `<div class="empty-box">No statements yet. Every query your services run shows up here.</div>`;
  return `<ol class="sql-log">${log
    .map((e) => {
      const st = sqlLogStatus(e);
      return `<li class="${st?.tone === "bad" ? "is-bad" : ""}"><span class="sql-log-kind kind-${esc(String(e.kind).toLowerCase())}">${esc(e.kind)}</span><code class="sql-code">${highlightSql(e.sql)}</code>${e.params ? `<span class="sql-log-params">${esc(e.params)}</span>` : ""}${
        st ? `<span class="sql-log-status is-${st.tone}">${esc(st.text)}</span>` : ""
      }</li>`;
    })
    .join("")}</ol>`;
}

function kv(label, value) {
  return `<div class="kv"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`;
}

function componentStateHtml(liveNode) {
  if (!liveNode) return "";
  const list = (title, lines) => (lines.length ? `<div class="mini-title">${esc(title)}</div><pre class="code-box">${esc(lines.join("\n"))}</pre>` : "");
  if (liveNode.cache) {
    const c = liveNode.cache;
    return `<div class="kv-grid">${kv("Hits", c.stats.hits)}${kv("Misses", c.stats.misses)}${kv("Lua calls", c.stats.luaCalls)}${kv("Stream adds", c.stats.streamAdds)}</div>
      ${list("Token buckets", c.buckets.map((b) => `${b.key}: ${b.tokens}/${b.capacity}`))}
      ${list(`Keys (${c.keys.length})`, c.keys.map((k) => `${k.key} (v${k.version}, ${k.hits} hits) = ${k.preview}`))}
      ${list("Streams", c.streams.map((s) => `${s.stream}: ${s.length} events (latest #${s.latestSeq})`))}`;
  }
  if (liveNode.queue) {
    const q = liveNode.queue;
    return `<div class="kv-grid">${kv("Ready", q.counts.READY)}${kv("Leased", q.counts.LEASED)}${kv("Done", q.counts.DONE)}${kv("DLQ", q.dlqCount)}</div>
      ${list("Recent items", q.items.slice(-8).map((i) => `#${i.seq} ${i.id} [${i.tenantId}] ${i.status} (attempt ${i.attempts})`))}`;
  }
  if (liveNode.storage) {
    const s = liveNode.storage;
    return `<div class="kv-grid">${kv("Blobs", s.blobs.length)}${kv("Dedup hits", s.stats.dedupHits)}${kv("Logical", `${s.stats.totalLogicalBytes.toLocaleString()} B`)}${kv("Stored", `${s.stats.totalStoredBytes.toLocaleString()} B`)}</div>
      ${list("Objects", s.blobs.map((b) => `${b.key} (${b.bytes.toLocaleString()} B, refs=${b.refs})`))}`;
  }
  if (liveNode.worker) {
    const w = liveNode.worker;
    return `<div class="kv-grid">${kv("Processed", w.processedCount)}${kv("Indexed docs", w.indexedDocs)}${kv("Index terms", w.indexedTerms)}${kv("External calls", w.externalCallCount)}</div>
      ${list("Recent ops", w.recentOps.slice(-6).map((o) => `[${o.op}] ${o.detail}`))}`;
  }
  return "";
}

const COMPONENT_STATE_TITLES = { cache: "Live Redis state", queue: "Live queue & DLQ", storage: "Live object storage", worker: "Live worker runtime" };

function overviewHtml(graph, liveState) {
  const dbs = graph.nodes.filter((n) => n.type === "database" || n.type === "authz");
  if (!dbs.length) return "";
  return `<span class="kicker">Live SQLite instances · ${dbs.length}</span>${dbs
    .map((d) => {
      const tbls = liveState?.nodes?.[d.id]?.sqlite?.tables || [];
      return `<button type="button" class="db-card" data-pick-node="${esc(d.id)}">
        <span class="type-tile type-${esc(d.type)}">${icon(d.type, 16)}</span>
        <span class="db-card-text"><strong>${esc(d.label)}</strong><span>${tbls.map((t) => `${esc(t.name)} (${t.rowCount})`).join(" · ") || "Empty schema"}</span></span>
        <span class="db-card-go">Open →</span></button>`;
    })
    .join("")}`;
}

// ---------------------------------------------------------------- chaos bar

const slowTip = (ms) => (Number(ms) > 0 ? `Slowed by +${Number(ms)}ms — click to restore full speed` : "Adds delay to every hop through this node — opens the latency slider");

/**
 * The ONE place faults are injected: a chaos bar pinned to the top of the inspector. It is always a
 * single row — `Crash · Slow ▾ · Partition · Pause`. Slow owns the latency slider: turning it on
 * expands the slider right below the bar, turning it off folds it away.
 */
export function chaosStripHtml(fault) {
  const lat = Number(fault.latencyMs || 0);
  const pills = [
    { key: "crash", on: Boolean(fault.crashed), ico: "crash", label: "Crash", tip: "Process dies: every hop into it fails until revived" },
    { key: "slow", on: lat > 0, ico: "slow", label: "Slow", warn: true, tip: slowTip(lat), caret: true },
    { key: "partition", on: Boolean(fault.partitioned), ico: "partition", label: "Partition", tip: "Cut off from its peers while it keeps running (split-brain)" },
    { key: "pause", on: Number(fault.pausedMs) > 0, ico: "pause", label: "Pause", warn: true, tip: "GC pause: freezes for 2s mid-work — long enough to outlive a lease or lock" },
  ];
  const open = lat > 0;
  return `<div class="chaos-strip" id="insp-chaos" role="group" aria-label="Chaos: inject faults into this component">
    <span class="chaos-strip-label">Chaos</span>
    ${pills
      .map(
        (p) =>
          `<button type="button" class="chaos-pill ${p.on ? (p.warn ? "is-warn" : "is-on") : ""}" data-quick-fault="${p.key}" data-warn="${p.warn ? 1 : 0}" aria-pressed="${p.on ? "true" : "false"}" ${
            p.caret ? `aria-expanded="${open ? "true" : "false"}" aria-controls="insp-latency-row"` : ""
          } title="${esc(p.tip)}">${icon(p.ico, 13)}<span data-pill-label>${esc(p.label)}</span>${p.caret ? `<span class="caret ${open ? "is-open" : ""}" aria-hidden="true">${icon("chevron", 11)}</span>` : ""}</button>`
      )
      .join("")}
  </div>
  <div class="latency-row ${lat > 0 ? "is-on" : ""}" id="insp-latency-row" data-latency-row ${open ? "" : "hidden"}>
    <label for="insp-latency">Latency</label>
    <input type="range" id="insp-latency" min="0" max="1000" step="50" value="${lat}" aria-label="Injected latency in milliseconds" />
    <output id="insp-latency-out" for="insp-latency">+${lat}ms</output>
  </div>`;
}

/** Paint the Slow pill + slider row for a latency value (called on every slider tick and live update). */
function paintLatency(container, ms, { fromSlider = false } = {}) {
  const lat = Number(ms) || 0;
  const row = container.querySelector("[data-latency-row]");
  const slider = container.querySelector("#insp-latency");
  const out = container.querySelector("#insp-latency-out");
  if (out) out.textContent = `+${lat}ms`;
  if (row) {
    row.classList.toggle("is-on", lat > 0);
    // Never collapse the row out from under a slider the learner is dragging down to 0.
    if (!fromSlider && document.activeElement !== slider) row.hidden = !(lat > 0);
    else if (lat > 0) row.hidden = false;
  }
  if (slider && !fromSlider && document.activeElement !== slider) slider.value = String(lat);
  const pill = container.querySelector('[data-quick-fault="slow"]');
  if (pill) {
    const open = row ? !row.hidden : lat > 0;
    pill.classList.toggle("is-warn", lat > 0);
    pill.setAttribute("aria-pressed", lat > 0 ? "true" : "false");
    pill.setAttribute("aria-expanded", open ? "true" : "false");
    pill.title = slowTip(lat);
    pill.querySelector(".caret")?.classList.toggle("is-open", open);
  }
}

/** Re-sync the whole chaos bar from live fault state (faults can also change from the canvas bar). */
function refreshChaosStrip(container, fault) {
  if (!container.querySelector(".chaos-strip")) return;
  const f = fault || {};
  const on = { crash: Boolean(f.crashed), partition: Boolean(f.partitioned), pause: Number(f.pausedMs) > 0 };
  for (const [key, isOn] of Object.entries(on)) {
    const pill = container.querySelector(`[data-quick-fault="${key}"]`);
    if (!pill) continue;
    pill.classList.toggle(pill.getAttribute("data-warn") === "1" ? "is-warn" : "is-on", isOn);
    pill.setAttribute("aria-pressed", isOn ? "true" : "false");
  }
  paintLatency(container, f.latencyMs);
}

// ---------------------------------------------------------------- execution pipeline (gateway / service)

/**
 * Compact ordered middleware stack: solid numbered blocks for the steps that run, each led by a
 * tiny arrow that wraps WITH it (a line never ends on a stranded `→`); optional steps that are off
 * are dashed `+ Enable …` blocks that flip their config knob.
 */
export function pipelineHtml(node, graph) {
  const steps = buildNodePipeline(node, graph);
  if (!steps.length) return "";
  const block = (s) => {
    if (s.kind === "toggle") {
      const on = s.state === "on";
      return `<button type="button" class="pipe-step ${on ? "is-on is-toggle" : "is-off"}" data-pipe-step="${esc(s.id)}" aria-pressed="${on}" title="${esc(`${s.hint}${s.hint ? " " : ""}${on ? "Click to disable." : "Click to enable."}`)}">${
        on ? `<span class="pipe-n">${s.n}</span>${esc(s.label)}` : `<span class="pipe-n">+</span>Enable ${esc(s.label)}`
      }</button>`;
    }
    if (s.state === "missing") return `<span class="pipe-step is-missing" title="${esc(`${s.hint} Not wired yet: drag a wire from this component to add the step.`)}"><span class="pipe-n">+</span>Wire ${esc(s.label)}</span>`;
    return `<span class="pipe-step is-on" title="${esc(s.hint)}"><span class="pipe-n">${s.n}</span>${esc(s.label)}</span>`;
  };
  return `<section class="insp-section pipe-section" id="insp-pipeline">
    <span class="kicker">Execution pipeline · per request</span>
    <ol class="pipe-flow">${steps.map((s, i) => `<li>${i ? `<span class="pipe-arrow" aria-hidden="true">→</span>` : ""}${block(s)}</li>`).join("")}</ol>
  </section>`;
}

// ---------------------------------------------------------------- tinker buttons (1-click micro-probes)

/** The real single-component probes each stateful node type offers (mirrors the server's PROBE_ACTIONS). */
export const TINKER_ACTIONS = {
  cache: [{ action: "flush_cache", label: "Flush cache", tip: "Drop every key: the next read is a cold miss (or a stampede under Burst)" }],
  queue: [{ action: "reclaim_leases", label: "Reclaim leases", tip: "Expire every outstanding lease now: leased jobs go back to READY" }],
  authz: [
    { action: "revoke_alice", label: "Revoke Alice", tip: "DELETE user:alice from team:eng and bump the revision — is a cached allow still served?" },
    { action: "reseed", label: "Reseed", tip: "Re-create the tuples from the schema + seed rows" },
  ],
  database: [
    { action: "clear_rows", label: "Clear rows", tip: "Empty every table, keeping the schema" },
    { action: "reseed", label: "Reseed DB", tip: "Re-create this database from its schema + seed rows" },
  ],
};

export function tinkerStripHtml(node) {
  const actions = TINKER_ACTIONS[node.type];
  if (!actions) return "";
  return `<div class="tinker-strip" id="insp-tinker" role="group" aria-label="Tinker: probe this one component">
    ${actions.map((a) => `<button type="button" class="chaos-pill tinker-pill" data-probe="${esc(a.action)}" title="${esc(a.tip)}">${esc(a.label)}</button>`).join("")}
  </div>`;
}

let sqlTab = "data"; // "data" | "config" — remembered across selections

/** Programmatically pick the Database/AuthZ inspector sub-tab (used by Locate / See rows). */
export function setInspectorTab(tab) {
  sqlTab = tab === "config" ? "config" : "data";
}

// ---------------------------------------------------------------- pane renderers

function sqlitePanel(node, liveNode, levelSchema = null) {
  const firstTable = liveNode?.sqlite?.tables?.[0]?.name || "items";
  // A database that is not running the level's schema cannot serve the level's endpoints: one click fixes it.
  const loadLevel =
    levelSchema && !hasLevelSchema(node, levelSchema)
      ? `<div class="level-schema-bar" role="note">
          <span>This database is not using the level's schema <code>${esc(levelSchema.tables.join(", "))}</code>.</span>
          <button type="button" class="btn btn-solid btn-xs" data-load-level-schema>Load level schema &amp; seed</button>
        </div>`
      : "";
  return `${loadLevel}
    <section class="insp-section" id="insp-tables">
      <div class="section-head"><span class="kicker">Live tables · real node:sqlite</span>${tinkerStripHtml(node)}</div>
      <div data-live="tables">${tablesHtml(node, liveNode?.sqlite)}</div>
    </section>
    <section class="insp-section">
      <span class="kicker">Recent SQL executed</span>
      <div data-live="recent-sql">${recentSqlHtml(liveNode?.sqlite)}</div>
    </section>
    <section class="insp-section">
      <div class="section-head"><span class="kicker">DDL schema editor</span>
        <button type="button" class="btn btn-solid btn-xs" data-apply-schema>Apply Schema</button></div>
      <textarea class="field-textarea code-area" rows="8" id="insp-schema-sql" spellcheck="false" aria-label="SQLite DDL schema">${esc(node.config?.schemaSql || "")}</textarea>
      <p class="muted-note">Applying a schema recreates this database (rows are cleared). Undo with ⌘Z.</p>
    </section>
    <section class="insp-section">
      <div class="section-head"><span class="kicker">Ad-hoc SQL console</span>
        <button type="button" class="btn btn-quiet btn-xs" data-run-sql>Execute <kbd>⌘↵</kbd></button></div>
      <textarea class="field-textarea code-area" rows="2" id="insp-query-sql" spellcheck="false" aria-label="SQL to run" placeholder="SELECT * FROM ${esc(firstTable)} LIMIT 20;"></textarea>
      <div id="insp-sql-output" data-node-id="${esc(node.id)}"></div>
    </section>`;
}

function sqlOutputHtml(res, sql) {
  if (!res) return `<div class="inline-error">Request failed — see the error message on the canvas.</div>`;
  if (!res.ok) return `<div class="inline-error">${esc(res.error || "SQL error")}</div>`;
  const rows = Array.isArray(res.rows) ? res.rows : [];
  const isRead = /^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(sql);
  if (!isRead) return `<div class="inline-ok">${icon("check", 13)} Statement executed. Live tables above are refreshed.</div>`;
  if (!rows.length) return `<div class="empty-box">Query returned 0 rows.</div>`;
  const columns = Object.keys(rows[0]).map((name) => ({ name }));
  return `<div class="sql-table-card"><div class="sql-table-head"><span class="sql-table-name">Result</span><span class="sql-table-meta">${rows.length} row${rows.length === 1 ? "" : "s"}${COLS_CUE_HTML}</span></div>${rowsTable(columns, rows, { prioritize: false })}</div>`;
}

export function updateInspectorLive({ container, graph, liveState, selected }) {
  trackFreshRows(liveState);
  if (!selected) {
    const ov = container.querySelector('[data-live="overview"]');
    if (ov) {
      ov.innerHTML = overviewHtml(graph, liveState);
      bindOverview(container);
    }
    return;
  }
  if (selected.kind !== "node") return;
  const node = graph.nodes.find((n) => n.id === selected.id);
  if (!node) return;
  const liveNode = liveState?.nodes?.[node.id];
  const set = (name, html) => {
    const el = container.querySelector(`[data-live="${name}"]`);
    if (!el) return;
    const keep = el.querySelector(".sql-table-scroll")?.scrollLeft || 0;
    el.innerHTML = html;
    if (keep) el.querySelectorAll(".sql-table-scroll").forEach((s) => (s.scrollLeft = keep));
    decorateScrollers(el);
  };
  set("tables", tablesHtml(node, liveNode?.sqlite));
  set("recent-sql", recentSqlHtml(liveNode?.sqlite));
  set("component", componentStateHtml(liveNode));
  refreshChaosStrip(container, liveNode?.fault);
}

let pickHandler = null;
function bindOverview(container) {
  container.querySelectorAll("[data-pick-node]").forEach((el) => {
    el.addEventListener("click", () => pickHandler?.(el.getAttribute("data-pick-node")));
  });
}

/**
 * True when a SQL console reply may still be painted: the captured output element is still in the
 * document, still belongs to the node the query ran against, and the workspace generation has not
 * moved (no level switch / reset while the query was in flight).
 */
export function canWriteSqlOutput(target, currentGen = null) {
  const el = target?.outEl;
  if (!el || !el.isConnected) return false;
  if ((el.dataset?.nodeId ?? el.getAttribute?.("data-node-id")) !== target.nodeId) return false;
  return target.gen === currentGen;
}

export function renderInspectorPane(ctx) {
  const { container, graph, liveState, selected, onMutateGraph, onSetFault, onApplySchema, onRunSql, onSelectNode, onDeleteSelected } = ctx;
  const annotations = ctx.annotations || { frames: [], texts: [], strokes: [] };
  const selectionCount = ctx.selectionCount || 0;
  trackFreshRows(liveState);
  pickHandler = onSelectNode;

  if (!selected && selectionCount > 1) {
    container.innerHTML = `
      <section class="insp-section">
        <span class="kicker">Selection</span>
        <h2 class="pane-title">${selectionCount} items selected</h2>
        <p class="pane-lede">Move them together, then keep going — exactly like Excalidraw.</p>
        <ul class="tip-list">
          <li><kbd>drag</kbd> any selected item to move the whole group</li>
          <li><kbd>←</kbd><kbd>↑</kbd><kbd>↓</kbd><kbd>→</kbd> nudge the group (<kbd>⇧</kbd> for a bigger step)</li>
          <li><kbd>⌘D</kbd> duplicates the group with its wires · <kbd>Alt</kbd>+<kbd>drag</kbd> clones while dragging</li>
          <li><kbd>⇧</kbd>+<kbd>click</kbd> adds or removes one item · <kbd>Esc</kbd> deselects</li>
        </ul>
        <div class="btn-row"><button type="button" class="btn btn-danger btn-xs" id="btn-del-sel">Delete ${selectionCount} items <kbd>⌫</kbd></button></div>
      </section>`;
    container.querySelector("#btn-del-sel")?.addEventListener("click", () => onDeleteSelected());
    return;
  }

  if (!selected) {
    container.innerHTML = `
      <section class="insp-section">
        <span class="kicker">Inspect</span>
        <h2 class="pane-title">Nothing selected</h2>
        <p class="pane-lede">Click a component to change how it really behaves, edit its SQLite schema, read its live rows, or break it in the Chaos Lab. Click a wire to rename or reverse it.</p>
        <ul class="tip-list">
          <li><kbd>drag</kbd> from a port dot to wire two components · <kbd>A</kbd> arrow tool</li>
          <li><kbd>drag</kbd> empty canvas to marquee-select · <kbd>Space</kbd>+<kbd>drag</kbd> pans</li>
          <li><kbd>F</kbd> zone frame · <kbd>T</kbd> text note · <kbd>P</kbd> pen — whiteboard marks, never executed</li>
          <li><kbd>⌘D</kbd> duplicates, <kbd>⌫</kbd> deletes, <kbd>⌘Z</kbd> undoes</li>
        </ul>
      </section>
      <section class="insp-section" data-live="overview">${overviewHtml(graph, liveState)}</section>`;
    bindOverview(container);
    return;
  }

  if (selected.kind === "frame" || selected.kind === "text" || selected.kind === "stroke") {
    const delBtn = (what) => `<button type="button" class="btn btn-danger btn-xs" id="btn-del-sel">Delete ${what} <kbd>⌫</kbd></button>`;
    if (selected.kind === "frame") {
      const f = annotations.frames.find((x) => x.id === selected.id);
      if (!f) return;
      container.innerHTML = `
        <section class="insp-section">
          <span class="kicker">Zone frame · whiteboard only</span>
          <div class="field-row"><label class="field-label" for="insp-frame-label">Title</label>
            <input type="text" class="field-input" id="insp-frame-label" value="${esc(f.label || "")}" placeholder="VPC, US-East, Read Path…" maxlength="40" /></div>
          <div class="field-row"><span class="field-label">Border</span>
            <div class="seg-tabs" role="group" aria-label="Frame border style">
              <button type="button" data-frame-style="dashed" class="${f.style === "solid" ? "" : "active"}">Dashed</button>
              <button type="button" data-frame-style="solid" class="${f.style === "solid" ? "active" : ""}">Solid</button>
            </div></div>
          <div class="btn-row">${delBtn("frame")}</div>
          <p class="muted-note">Frames label an architectural boundary. Dragging a frame carries everything inside it; drag the corner handle to resize. They never affect the runtime.</p>
        </section>`;
      container.querySelector("#insp-frame-label")?.addEventListener("input", (ev) => {
        f.label = ev.target.value;
        ctx.onMutateAnnotation?.({ coalesce: `frame:${f.id}` });
      });
      container.querySelectorAll("[data-frame-style]").forEach((b) =>
        b.addEventListener("click", () => {
          f.style = b.getAttribute("data-frame-style");
          ctx.onMutateAnnotation?.({ rerender: true });
        })
      );
    } else if (selected.kind === "text") {
      const t = annotations.texts.find((x) => x.id === selected.id);
      if (!t) return;
      container.innerHTML = `
        <section class="insp-section">
          <span class="kicker">Text note · whiteboard only</span>
          <textarea class="field-textarea code-area" rows="4" id="insp-text-note" spellcheck="false" aria-label="Text note">${esc(t.text)}</textarea>
          <div class="btn-row">${delBtn("note")}</div>
          <p class="muted-note">Capacity math, QPS estimates, SLA budgets. Double-click the note on the canvas to edit it in place.</p>
        </section>`;
      container.querySelector("#insp-text-note")?.addEventListener("input", (ev) => {
        if (!ev.target.value.trim()) return; // an empty note is deleted on the canvas, not here
        t.text = ev.target.value.replace(/\s+$/, "");
        ctx.onMutateAnnotation?.({ coalesce: `text:${t.id}` });
      });
    } else {
      const k = annotations.strokes.find((x) => x.id === selected.id);
      if (!k) return;
      const cur = INK_COLORS[k.color] ? k.color : DEFAULT_INK;
      container.innerHTML = `
        <section class="insp-section">
          <span class="kicker">Freehand ink · whiteboard only</span>
          <p class="pane-lede">A pen stroke. Drag it to move, <kbd>Alt</kbd>+<kbd>drag</kbd> to clone it.</p>
          <div class="field-row"><span class="field-label" id="ink-swatch-label">Ink colour</span>
            <div class="ink-swatches" role="radiogroup" aria-labelledby="ink-swatch-label">${Object.entries(INK_COLORS)
              .map(([name, hex]) => `<button type="button" role="radio" class="ink-swatch ${name === cur ? "active" : ""}" data-ink="${name}" aria-checked="${name === cur}" aria-label="${name}" title="${name[0].toUpperCase()}${name.slice(1)}" style="--pen:${hex}"></button>`)
              .join("")}</div></div>
          <div class="btn-row">${delBtn("stroke")}</div>
          <p class="muted-note">New strokes use the last colour you picked. Red is best kept for the thing that breaks.</p>
        </section>`;
      container.querySelectorAll("[data-ink]").forEach((b) =>
        b.addEventListener("click", () => {
          k.color = b.getAttribute("data-ink");
          ctx.onInkColor?.(k.color);
          ctx.onMutateAnnotation?.({ rerender: true });
        })
      );
    }
    container.querySelector("#btn-del-sel")?.addEventListener("click", () => onDeleteSelected());
    return;
  }

  if (selected.kind === "edge") {
    const edge = graph.edges.find((e) => e.id === selected.id);
    if (!edge) return;
    const fromN = graph.nodes.find((n) => n.id === edge.from);
    const toN = graph.nodes.find((n) => n.id === edge.to);
    const end = (n) => `<span class="node-chip type-${esc(n?.type || "service")}"><span class="node-dot"></span>${esc(n?.label || "?")}</span>`;
    container.innerHTML = `
      <section class="insp-section">
        <span class="kicker">Wire</span>
        <div class="edge-ends">${end(fromN)}<span class="edge-arrow">→</span>${end(toN)}</div>
        <div class="field-row">
          <label class="field-label" for="insp-edge-label">Label</label>
          <input type="text" class="field-input" id="insp-edge-label" value="${esc(edge.label || "")}" placeholder="HTTP, SQL, REDIS…" />
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-quiet btn-xs" id="btn-edge-rev">Reverse direction</button>
          <button type="button" class="btn btn-danger btn-xs" id="btn-del-sel">Delete wire <kbd>⌫</kbd></button>
        </div>
        <p class="muted-note">Requests only flow along wires in the direction of the arrow.</p>
      </section>`;
    container.querySelector("#insp-edge-label")?.addEventListener("input", (ev) => {
      edge.label = ev.target.value;
      onMutateGraph("edit", { coalesce: `edge:${edge.id}` });
    });
    container.querySelector("#btn-edge-rev")?.addEventListener("click", () => {
      [edge.from, edge.to] = [edge.to, edge.from];
      onMutateGraph("structure");
    });
    container.querySelector("#btn-del-sel")?.addEventListener("click", () => onDeleteSelected());
    return;
  }

  const node = graph.nodes.find((n) => n.id === selected.id);
  if (!node) return;
  const meta = NODE_TYPE_MAP.get(node.type);
  const liveNode = liveState?.nodes?.[node.id];
  const fault = liveNode?.fault || { crashed: false, latencyMs: 0, pausedMs: 0, partitioned: false };
  const isSql = node.type === "database" || node.type === "authz";
  const stateTitle = COMPONENT_STATE_TITLES[node.type];

  container.innerHTML = `
    <section class="insp-section insp-headsec">
      <div class="insp-head">
        <span class="type-tile type-${esc(node.type)}">${icon(node.type, 18)}</span>
        <div class="insp-head-text"><span class="kicker">${esc(meta?.label || node.type)}</span><code class="cfg-key">${esc(node.id)}</code></div>
      </div>
      <div class="field-grid-2">
        <div class="field-row"><label class="field-label" for="insp-node-label">Name</label>
          <input type="text" class="field-input" id="insp-node-label" value="${esc(node.label)}" /></div>
        <div class="field-row"><label class="field-label" for="insp-node-note">Subtitle</label>
          <input type="text" class="field-input" id="insp-node-note" value="${esc(node.note || "")}" /></div>
      </div>
    </section>

    <div class="insp-sticky">
      ${chaosStripHtml(fault)}
      ${
        isSql
          ? `<div class="seg-tabs insp-tabs" role="tablist" aria-label="Database inspector sections">
              <button type="button" role="tab" data-insp-tab="data" class="${sqlTab === "data" ? "active" : ""}" aria-selected="${sqlTab === "data"}">Data &amp; SQL</button>
              <button type="button" role="tab" data-insp-tab="config" class="${sqlTab === "config" ? "active" : ""}" aria-selected="${sqlTab === "config"}">Config</button>
            </div>`
          : ""
      }
    </div>

    ${isSql ? `<div data-insp-panel="data" ${sqlTab === "data" ? "" : "hidden"}>${sqlitePanel(node, liveNode, ctx.levelSchema || null)}</div>` : ""}

    <div data-insp-panel="config" ${isSql && sqlTab !== "config" ? "hidden" : ""}>
      ${pipelineHtml(node, graph)}
      <section class="insp-section">
        <span class="kicker">Runtime configuration</span>
        <div class="cfg-list">${renderConfigFields(node)}</div>
      </section>
    </div>

    ${!isSql && stateTitle ? `<section class="insp-section"><div class="section-head"><span class="kicker">${stateTitle}</span>${tinkerStripHtml(node)}</div><div data-live="component">${componentStateHtml(liveNode)}</div></section>` : ""}
  `;

  decorateScrollers(container);

  // Data & SQL / Config switcher: toggles panels in place (the SQL console keeps its text).
  container.querySelectorAll("[data-insp-tab]").forEach((btn) =>
    btn.addEventListener("click", () => {
      sqlTab = btn.getAttribute("data-insp-tab");
      container.querySelectorAll("[data-insp-tab]").forEach((b) => {
        const on = b === btn;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", on ? "true" : "false");
      });
      container.querySelectorAll("[data-insp-panel]").forEach((p) => (p.hidden = p.getAttribute("data-insp-panel") !== sqlTab));
      decorateScrollers(container);
    })
  );

  // Chaos bar. Fault state is read LIVE at click time (never from the render-time snapshot), so
  // the pills, the slider and the canvas action bar can never disagree about what is injected.
  const liveFault = () => ctx.getFault?.(node.id) || fault;
  const slider = container.querySelector("#insp-latency");
  container.querySelectorAll("[data-quick-fault]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const k = btn.getAttribute("data-quick-fault");
      const f = liveFault();
      if (k === "crash") onSetFault(node.id, { crashed: !f.crashed });
      else if (k === "slow") onSetFault(node.id, { latencyMs: Number(f.latencyMs) > 0 ? 0 : Number(slider?.value) > 0 ? Number(slider.value) : 400 });
      else if (k === "pause") onSetFault(node.id, { pausedMs: Number(f.pausedMs) > 0 ? 0 : 2000 });
      else onSetFault(node.id, { partitioned: !f.partitioned });
    })
  );
  // Dragging repaints the sticky Slow pill on every tick; releasing commits the fault.
  slider?.addEventListener("input", () => paintLatency(container, slider.value, { fromSlider: true }));
  slider?.addEventListener("change", () => {
    onSetFault(node.id, { latencyMs: Number(slider.value) }, { rerender: false });
    if (Number(slider.value) === 0) slider.blur(); // released at 0 = Slow is off: the row folds away
  });

  // Tinker buttons: one real probe against this component's live state.
  container.querySelectorAll("[data-probe]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      await ctx.onProbe?.(node.id, btn.getAttribute("data-probe"));
      if (btn.isConnected) btn.disabled = false;
    })
  );

  // Execution pipeline: a toggle block flips its exact config knob and snaps into its slot. The
  // section is repainted in place (the config switches below follow), so nothing scrolls or blinks.
  const mountPipeline = (snapId = null) => {
    const steps = new Map(buildNodePipeline(node, graph).map((s) => [s.id, s]));
    container.querySelectorAll("[data-pipe-step]").forEach((btn) => {
      if (btn.getAttribute("data-pipe-step") === snapId) {
        btn.classList.add("is-snap");
        btn.focus({ preventScroll: true });
      }
      btn.addEventListener("click", () => {
        const step = steps.get(btn.getAttribute("data-pipe-step"));
        if (!step?.patch) return;
        node.config = { ...(node.config || {}), ...step.patch };
        for (const [key, value] of Object.entries(step.patch)) {
          const input = container.querySelector(`[data-cfg-key="${CSS.escape(key)}"]`);
          if (!input) continue;
          if (input.getAttribute("data-cfg-type") === "bool") input.checked = Boolean(value);
          else input.value = String(value);
        }
        onMutateGraph("config");
        refreshPipeline(step.id);
      });
    });
  };
  const refreshPipeline = (snapId = null) => {
    const el = container.querySelector("#insp-pipeline");
    if (!el) return;
    el.outerHTML = pipelineHtml(node, graph);
    mountPipeline(snapId);
  };
  mountPipeline();

  // Name / subtitle: mutate in place, never re-render (keeps focus + caret).
  container.querySelector("#insp-node-label")?.addEventListener("input", (ev) => {
    node.label = ev.target.value;
    onMutateGraph("edit", { coalesce: `label:${node.id}` });
  });
  container.querySelector("#insp-node-note")?.addEventListener("input", (ev) => {
    node.note = ev.target.value;
    onMutateGraph("edit", { coalesce: `note:${node.id}` });
  });

  // Config inputs: text/number/toggle update in place; only `role` rebuilds the form.
  container.querySelectorAll("[data-cfg-key]").forEach((input) => {
    const key = input.getAttribute("data-cfg-key");
    const kind = input.getAttribute("data-cfg-type");
    input.addEventListener(kind === "bool" || kind === "select" ? "change" : "input", () => {
      if (!node.config) node.config = {};
      if (kind === "bool") node.config[key] = input.checked;
      else if (kind === "number") {
        if (input.value.trim() === "" || Number.isNaN(Number(input.value))) return; // mid-edit: keep last good value
        node.config[key] = Number(input.value);
      } else node.config[key] = input.value;
      if (key === "role") onMutateGraph("structure");
      else onMutateGraph("config", { coalesce: kind === "bool" || kind === "select" ? null : `cfg:${node.id}:${key}` });
      if (key !== "role") refreshPipeline();
    });
  });

  // Apply SQLite schema
  container.querySelector("[data-apply-schema]")?.addEventListener("click", () => {
    onApplySchema(node.id, container.querySelector("#insp-schema-sql")?.value || "");
  });
  container.querySelector("[data-load-level-schema]")?.addEventListener("click", () => {
    if (ctx.levelSchema) onApplySchema(node.id, ctx.levelSchema.schemaSql, ctx.levelSchema.seedSql || "");
  });

  // Ad-hoc SQL console: output box survives the live-table refresh.
  const runSql = async () => {
    const sql = container.querySelector("#insp-query-sql")?.value || "";
    // Capture the exact output box, its node and the workspace generation BEFORE the request: the
    // reply may only be written back into that same box, for that same node, on that same board.
    const outEl = container.querySelector("#insp-sql-output");
    if (!sql.trim() || !outEl) return;
    const target = { outEl, nodeId: node.id, gen: ctx.getGeneration?.() ?? null };
    const res = await onRunSql(node.id, sql);
    if (!canWriteSqlOutput(target, ctx.getGeneration?.() ?? null)) return;
    outEl.innerHTML = sqlOutputHtml(res, sql);
  };
  container.querySelector("[data-run-sql]")?.addEventListener("click", runSql);
  container.querySelector("#insp-query-sql")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      ev.stopPropagation();
      runSql();
    }
  });
}

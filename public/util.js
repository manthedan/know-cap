// Shared, dependency-free helpers for the studio UI.

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Escape text, then turn inline `code` spans into styled <code> (never show raw backticks). */
export function richText(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/`/g, "");
}

const SQL_KEYWORDS = new Set(
  (
    "SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE INDEX UNIQUE PRIMARY KEY NOT NULL DEFAULT " +
    "AND OR ORDER BY GROUP LIMIT OFFSET JOIN LEFT INNER ON AS COUNT SUM MAX MIN DISTINCT IF EXISTS CONFLICT DO NOTHING " +
    "RETURNING INTEGER TEXT REAL BLOB AUTOINCREMENT DROP ALTER ADD COLUMN BEGIN COMMIT ROLLBACK IN IS LIKE DESC ASC " +
    "REPLACE COALESCE CASE WHEN THEN ELSE END HAVING UNION ALL PRAGMA REFERENCES FOREIGN CHECK"
  ).split(" ")
);

/** Tiny SQL syntax highlighter -> safe HTML. */
export function highlightSql(sql) {
  const src = String(sql ?? "");
  const re = /('(?:[^']|'')*')|(--[^\n]*)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)|(\?)|([\s\S])/g;
  let out = "";
  let m;
  while ((m = re.exec(src))) {
    if (m[1]) out += `<span class="sql-str">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="sql-com">${esc(m[2])}</span>`;
    else if (m[3]) out += `<span class="sql-num">${esc(m[3])}</span>`;
    else if (m[4]) out += SQL_KEYWORDS.has(m[4].toUpperCase()) ? `<span class="sql-kw">${esc(m[4])}</span>` : esc(m[4]);
    else if (m[5]) out += `<span class="sql-num">?</span>`;
    else out += esc(m[6]);
  }
  return out;
}

/** Validate the request draft. Returns parsed values plus per-field inline errors. */
export function validateDraft(draft) {
  const out = { headers: {}, body: {}, headersError: null, bodyError: null, pathError: null };
  const parse = (text, label) => {
    const raw = String(text ?? "").trim();
    if (!raw) return { value: {} };
    try {
      const v = JSON.parse(raw);
      if (v === null || typeof v !== "object" || Array.isArray(v)) return { error: `${label} must be a JSON object, e.g. {"key": "value"}` };
      return { value: v };
    } catch (err) {
      return { error: `${label} is not valid JSON — ${String(err.message || err).replace(/^JSON\.parse: /, "")}` };
    }
  };
  const h = parse(draft.headersText, "Headers");
  if (h.error) out.headersError = h.error;
  else out.headers = h.value;
  if (draft.method !== "GET") {
    const b = parse(draft.bodyText, "Body");
    if (b.error) out.bodyError = b.error;
    else out.body = b.value;
  }
  if (!String(draft.path || "").startsWith("/")) out.pathError = "Path must start with / (e.g. /v1/jobs)";
  out.valid = !out.headersError && !out.bodyError && !out.pathError;
  out.firstError = out.pathError || out.headersError || out.bodyError;
  return out;
}

/** Split an editable path string into its bare path and a query-param object. */
export function splitPathQuery(rawPath) {
  const raw = String(rawPath || "");
  const hashless = raw.split("#")[0];
  const i = hashless.indexOf("?");
  if (i < 0) return { path: hashless, query: {} };
  const query = {};
  for (const [k, v] of new URLSearchParams(hashless.slice(i + 1))) query[k] = v;
  return { path: hashless.slice(0, i), query };
}

/** Fold a preset's `query` object into its path so the Path field is the single source of truth. */
export function foldQueryIntoPath(path, query) {
  const base = String(path || "");
  const entries = Object.entries(query || {});
  if (!entries.length) return base;
  const qs = entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
  return `${base}${base.includes("?") ? "&" : "?"}${qs}`;
}

/**
 * Percent-encode a request path for a URL without double-encoding: a valid `%XX` escape the learner
 * typed is kept as-is (`%20` never becomes `%2520`), raw spaces / unsafe characters are encoded, and
 * a stray `%` that is not an escape becomes `%25`.
 */
export function encodeCurlPath(path) {
  return String(path ?? "")
    .split(/(%[0-9A-Fa-f]{2})/)
    .map((part, i) => {
      if (i % 2) return part; // an existing, valid escape
      try {
        return encodeURI(part);
      } catch {
        return encodeURI(part.replace(/[\uD800-\uDFFF]/g, "\uFFFD")); // lone surrogate
      }
    })
    .join("");
}

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/**
 * Build the live terminal cURL command for the current draft. Query params come from the Path only.
 * `workspaceId` pins the request to the tab it was copied from (`X-Workspace-Id`); without it a
 * terminal curl lands in whichever tab was active last.
 */
export function buildCurl(draft, origin = "http://127.0.0.1:4242", workspaceId = null) {
  const v = validateDraft(draft);
  const { path, query } = splitPathQuery(draft.path);
  const qs = foldQueryIntoPath("", query);
  const url = `${origin}/sandbox${encodeCurlPath(path)}${qs}`;
  const parts = ["curl"];
  if (draft.method !== "GET") parts.push(`-X ${draft.method}`);
  parts.push(shq(url));
  if (workspaceId) parts.push(`\\\n  -H ${shq(`X-Workspace-Id: ${workspaceId}`)}`);
  if (!v.headersError) for (const [k, val] of Object.entries(v.headers)) parts.push(`\\\n  -H ${shq(`${k}: ${val}`)}`);
  if (draft.method !== "GET") {
    parts.push(`\\\n  -H 'Content-Type: application/json'`);
    const body = v.bodyError ? String(draft.bodyText || "").replace(/\s+/g, " ") : JSON.stringify(v.body);
    parts.push(`\\\n  -d ${shq(body)}`);
  }
  return parts.join(" ");
}

export const buildCurlCommand = buildCurl;

// ---------------------------------------------------------------- draft sanitising

/** Largest world coordinate a saved draft may carry: keeps SVG maths and PNG export finite. */
export const GEOMETRY_LIMIT = 100000;

/** Strict finite number: anything else (strings, NaN, ±Infinity, objects) becomes `fallback`. */
export function finiteNum(v, fallback = 0, { min = -GEOMETRY_LIMIT, max = GEOMETRY_LIMIT } = {}) {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
}

const isId = (v) => typeof v === "string" && v.length > 0 && v.length <= 128;
const str = (v, fallback = "") => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : fallback);
const plainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * Coerce an untrusted graph (a saved draft, a server reply) into a well-formed one. Geometry is
 * interpolated straight into SVG attributes by the renderer, so `x` / `y` must be real finite
 * numbers: a string such as `0"><script>` can never reach the markup. Nodes without a usable id or
 * type are dropped, as are wires whose endpoints do not exist.
 */
export function sanitizeGraph(graph) {
  const seen = new Set();
  const nodes = [];
  for (const n of Array.isArray(graph?.nodes) ? graph.nodes : []) {
    if (!plainObj(n) || !isId(n.id) || !isId(n.type) || seen.has(n.id)) continue;
    seen.add(n.id);
    nodes.push({ ...n, label: str(n.label), note: str(n.note), x: finiteNum(n.x), y: finiteNum(n.y), config: plainObj(n.config) ? n.config : {} });
  }
  const seenEdges = new Set();
  const edges = [];
  for (const e of Array.isArray(graph?.edges) ? graph.edges : []) {
    if (!plainObj(e) || !isId(e.id) || seenEdges.has(e.id)) continue;
    if (!seen.has(e.from) || !seen.has(e.to) || e.from === e.to) continue;
    seenEdges.add(e.id);
    edges.push({ ...e, label: str(e.label) });
  }
  return { nodes, edges };
}

/**
 * Coerce untrusted whiteboard annotations (frames, text notes, ink) into well-formed ones: finite
 * clamped geometry everywhere, string-only text, `[x, y]` number pairs for every pen point.
 */
export function sanitizeAnnotations(a) {
  const arr = (x) => (Array.isArray(x) ? x : []);
  const ok = (x) => plainObj(x) && isId(x.id);
  const size = (v, lo) => finiteNum(v, lo, { min: lo, max: GEOMETRY_LIMIT });
  return {
    frames: arr(a?.frames)
      .filter((f) => ok(f) && Number.isFinite(f.x) && Number.isFinite(f.w) && typeof f.x === "number" && typeof f.w === "number")
      .map((f) => ({ id: f.id, x: finiteNum(f.x), y: finiteNum(f.y), w: size(f.w, 72), h: size(f.h, 48), label: str(f.label, "Zone"), style: f.style === "solid" ? "solid" : "dashed" })),
    texts: arr(a?.texts)
      .filter((t) => ok(t) && typeof t.text === "string")
      .map((t) => ({ id: t.id, x: finiteNum(t.x), y: finiteNum(t.y), text: t.text })),
    strokes: arr(a?.strokes)
      .filter((s) => ok(s) && Array.isArray(s.points))
      .map((s) => ({
        id: s.id,
        color: str(s.color),
        points: s.points.filter((p) => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number" && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [finiteNum(p[0]), finiteNum(p[1])]),
      }))
      .filter((s) => s.points.length > 1),
  };
}

/** One call for a whole saved draft: `{ graph, annotations }` in, safe-to-render copies out. */
export function sanitizeDraft(draft) {
  return { graph: sanitizeGraph(draft?.graph), annotations: sanitizeAnnotations(draft?.annotations) };
}

// ---------------------------------------------------------------- async race guards (pure)

/**
 * Verdict for a challenge report that just arrived, given the ticket captured when the run was
 * dispatched: "discard" (another level / workspace generation), "stale" (same board, but the graph
 * changed mid-flight) or "fresh".
 */
export function classifyEvalResponse(flight, now) {
  if (!flight || flight.gen !== now.gen || flight.levelId !== now.levelId) return "discard";
  return flight.sig === now.sig ? "fresh" : "stale";
}

/**
 * Reward maths for a challenge report. `usedReference` MUST be the flag captured at dispatch: a run
 * on the loaded Reference design is a preview and never grants stars / XP, whatever the board looks
 * like by the time the response lands.
 */
export function evalRewards({ report, prev = {}, usedReference = false, hasSolution = false, xpReward = 0 }) {
  const prevXp = Number(prev?.xp || 0);
  const prevStars = Number(prev?.stars || 0);
  const preview = Boolean(usedReference) && Boolean(hasSolution);
  const earned = Number(report?.xpEarned || 0);
  const xpDelta = preview ? 0 : Math.max(0, earned - prevXp);
  const xpLabel = preview
    ? "Reference preview"
    : xpDelta > 0
    ? `+${xpDelta} XP`
    : earned > 0 && earned >= prevXp
    ? `${earned}/${xpReward} XP · Personal best`
    : `${earned}/${xpReward} XP${prevXp ? ` · best ${prevXp}` : ""}`;
  const progress = preview ? null : { stars: Math.max(prevStars, Number(report?.stars || 0)), xp: Math.max(prevXp, earned) };
  return { preview, xpDelta, xpLabel, progress };
}

/**
 * Orders live-state replies. Every request that carries the graph takes a ticket at dispatch; a
 * reply is applied only if it belongs to the current workspace generation and is not older than a
 * reply already applied — so a late sync can never repaint the board with an older graph's state.
 */
export function createRevisionGate() {
  let sent = 0;
  let applied = 0;
  let gen = 0;
  return {
    get generation() {
      return gen;
    },
    /** A level load / reset: everything still in flight belongs to the previous board. */
    bumpGeneration() {
      return ++gen;
    },
    ticket() {
      return { rev: ++sent, gen };
    },
    isCurrent(ticket) {
      return Boolean(ticket) && ticket.gen === gen;
    },
    accept(ticket) {
      if (!ticket || ticket.gen !== gen || ticket.rev < applied) return false;
      applied = ticket.rev;
      return true;
    },
  };
}

/**
 * Strictly serial async queue: each task starts only after the previous one settled, in the order
 * it was enqueued, and a failing task never blocks the ones behind it.
 */
export function createSerialQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}

/** A live trace "passes" when it returned < 400 and broke no invariant. */
export const tracePassed = (trace) => Boolean(trace) && Number(trace.status) < 400 && !(trace.violations || []).length;

/** A saved canvas is restorable when it is a well-formed graph — including a deliberately empty one. */
export const isSavedGraph = (g) => Boolean(g) && Array.isArray(g.nodes) && Array.isArray(g.edges);

/**
 * Per-tab drafts: every write goes to this tab's sessionStorage slot (`key@workspaceId`) AND to
 * localStorage. A reload restores the tab's own draft; a fresh visit (new workspace id, empty
 * session slot) falls back to the last draft any tab saved. All storage access is best-effort.
 */
export function createDraftStore({ session, local, workspaceId }) {
  const slot = (key) => `${key}@${workspaceId}`;
  const read = (area, key) => {
    try {
      const raw = area?.getItem(key);
      return raw == null ? undefined : JSON.parse(raw);
    } catch {
      return undefined;
    }
  };
  const write = (area, key, value) => {
    try {
      area?.setItem(key, JSON.stringify(value));
    } catch {
      // quota / private mode
    }
  };
  return {
    get(key, fallback = null) {
      const own = read(session, slot(key));
      if (own !== undefined) return own;
      const shared = read(local, key);
      return shared === undefined ? fallback : shared;
    },
    set(key, value) {
      write(session, slot(key), value);
      write(local, key, value);
    },
    has(key) {
      return read(session, slot(key)) !== undefined || read(local, key) !== undefined;
    },
  };
}

export function statusClass(status) {
  if (status == null) return "";
  return status < 300 ? "status-2xx" : status < 500 ? "status-4xx" : "status-5xx";
}

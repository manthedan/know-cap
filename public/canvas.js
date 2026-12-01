import { ICON_PATHS } from "./icons.js";
import { describeConnection } from "./learn.js";
import { finiteNum, sanitizeAnnotations, tracePassed } from "./util.js";

export const NODE_W = 166;
export const NODE_H = 76;
const GRID_STEP = 12;
const EDGE_TIP_GAP = 5;
const EDGE_CORNER_R = 8;
const LABEL_H = 18;
const FOOT_Y = 50;

export const NODE_CATALOG = [
  { type: "client", label: "Client", short: "Client", badge: "CLI", defaultTitle: "Web Client", defaultNote: "HTTP / SSE", defaultConfig: { sendIdempotencyKey: true } },
  { type: "gateway", label: "Gateway", short: "Gateway", badge: "GW", defaultTitle: "API Gateway", defaultNote: "LB · Rate Limit", defaultConfig: { rateLimitEnabled: false, limitPerWindow: 5, failPolicy: "fail_open" } },
  { type: "service", label: "REST API", short: "API", badge: "API", defaultTitle: "REST Service", defaultNote: "Stateless API", defaultConfig: { role: "generic_rest" } },
  {
    type: "database",
    label: "SQLite DB",
    short: "SQLite",
    badge: "SQL",
    defaultTitle: "SQLite Primary",
    defaultNote: "Real node:sqlite",
    defaultConfig: {
      role: "primary",
      schemaSql: `CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  status TEXT DEFAULT 'active'
);`,
    },
  },
  { type: "cache", label: "Redis Cache", short: "Cache", badge: "CACHE", defaultTitle: "Redis Cache", defaultNote: "KV / Lua / Stream", defaultConfig: { mode: "kv_cache", ttlSeconds: 60 } },
  { type: "queue", label: "Queue", short: "Queue", badge: "MQ", defaultTitle: "Job Queue", defaultNote: "Leases · Fair", defaultConfig: { mode: "fair_tenant_queue", leaseTimeoutMs: 2500, maxAttempts: 3, dlqEnabled: true } },
  { type: "storage", label: "Object Store", short: "Store", badge: "S3", defaultTitle: "CAS Blob Store", defaultNote: "SHA-256 blobs", defaultConfig: { contentAddressed: true } },
  { type: "worker", label: "Worker", short: "Worker", badge: "WRK", defaultTitle: "Async Worker", defaultNote: "Jobs / Shards", defaultConfig: { role: "job_worker", heartbeatEnabled: true } },
  {
    type: "authz",
    label: "AuthZ DB",
    short: "AuthZ",
    badge: "ACL",
    defaultTitle: "Zanzibar SQLite",
    defaultNote: "Tuples + Zookie",
    defaultConfig: {
      watermarkEnabled: true,
      zeroReindexAcl: true,
      schemaSql: `CREATE TABLE authz_tuples (object TEXT, relation TEXT, subject TEXT);`,
    },
  },
];

export const NODE_TYPE_MAP = new Map(NODE_CATALOG.map((t) => [t.type, t]));

/** Smart default label for a freshly drawn wire, based on what it points at. */
export function defaultEdgeLabel(from, to) {
  switch (to?.type) {
    case "database":
      return "SQL";
    case "authz":
      return "AUTHZ";
    case "cache":
      return "REDIS";
    case "queue":
      return "QUEUE";
    case "storage":
      return "S3";
    case "worker":
      return from?.type === "queue" ? "PULL" : "RPC";
    case "client":
      return "SSE";
    default:
      return "HTTP";
  }
}

const snap = (v) => Math.round(v / GRID_STEP) * GRID_STEP;
const newId = (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 7)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function xmlEscape(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function trunc(text, max) {
  const s = String(text || "").trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function nodeRect(n) {
  return { x1: n.x, y1: n.y, x2: n.x + NODE_W, y2: n.y + NODE_H, cx: n.x + NODE_W / 2, cy: n.y + NODE_H / 2 };
}

const rectsHit = (a, b) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;

// ---------------------------------------------------------------- edge routing

const SLOT_V = 18; // spacing between wires sharing a left/right side
const SLOT_H = 28; // spacing between wires sharing a top/bottom side
const clampN = (v, lo, hi) => (hi < lo ? (lo + hi) / 2 : Math.max(lo, Math.min(hi, v)));

/** Which side each end of a wire leaves / enters, and whether it can run dead straight. */
function edgeShape(a, b) {
  const A = nodeRect(a);
  const B = nodeRect(b);
  const dx = B.cx - A.cx;
  const dy = B.cy - A.cy;
  const right = dx >= 0;
  const down = dy >= 0;
  const gapX = Math.abs(dx) - NODE_W;
  const gapY = Math.abs(dy) - NODE_H;
  if (gapX > 10 && -gapY >= NODE_H * 0.4) return { kind: "h", straight: true, aSide: right ? "e" : "w", bSide: right ? "w" : "e", A, B, right, down };
  if (gapY > 10 && -gapX >= NODE_W * 0.4) return { kind: "v", straight: true, aSide: down ? "s" : "n", bSide: down ? "n" : "s", A, B, right, down };
  if (Math.abs(dx) >= Math.abs(dy) && gapX > 24) return { kind: "h", straight: false, aSide: right ? "e" : "w", bSide: right ? "w" : "e", A, B, right, down };
  return { kind: "l", aSide: down ? "s" : "n", bSide: right ? "w" : "e", A, B, right, down };
}

/** Polyline for one wire. `aOff` / `bOff` slide the anchor along the exit / entry side (fan-out lanes). */
function buildRoute(shape, aOff = 0, bOff = 0) {
  const { A, B, right, down } = shape;
  if (shape.kind === "h") {
    const xa = right ? A.x2 : A.x1;
    const xbRaw = right ? B.x1 : B.x2;
    const xb = right ? B.x1 - EDGE_TIP_GAP : B.x2 + EDGE_TIP_GAP;
    if (shape.straight) {
      const mid = (Math.max(A.y1, B.y1) + Math.min(A.y2, B.y2)) / 2;
      const y = clampN(mid + aOff + bOff, Math.max(A.y1, B.y1) + 8, Math.min(A.y2, B.y2) - 8);
      return [{ x: xa, y }, { x: xb, y }];
    }
    const ya = A.cy + aOff;
    const yb = B.cy + bOff;
    if (Math.abs(ya - yb) < 1) return [{ x: xa, y: ya }, { x: xb, y: ya }];
    // Lanes that travel further turn earlier, so sibling wires never cross or share a trunk.
    const s = yb > ya ? 1 : -1;
    const dir = right ? 1 : -1;
    const midX = clampN((xa + xbRaw) / 2 - dir * s * (aOff + bOff) * 0.7, Math.min(xa, xbRaw) + 10, Math.max(xa, xbRaw) - 10);
    return [{ x: xa, y: ya }, { x: midX, y: ya }, { x: midX, y: yb }, { x: xb, y: yb }];
  }
  if (shape.kind === "v") {
    const ya = down ? A.y2 : A.y1;
    const yb = down ? B.y1 - EDGE_TIP_GAP : B.y2 + EDGE_TIP_GAP;
    const mid = (Math.max(A.x1, B.x1) + Math.min(A.x2, B.x2)) / 2;
    const x = clampN(mid + aOff + bOff, Math.max(A.x1, B.x1) + 12, Math.min(A.x2, B.x2) - 12);
    return [{ x, y: ya }, { x, y: yb }];
  }
  const xa = clampN(A.cx + aOff, A.x1 + 12, A.x2 - 12);
  const yb = B.cy + bOff;
  return [
    { x: xa, y: down ? A.y2 : A.y1 },
    { x: xa, y: yb },
    { x: right ? B.x1 - EDGE_TIP_GAP : B.x2 + EDGE_TIP_GAP, y: yb },
  ];
}

/** Route a single wire in isolation (rubber-band preview, tests). */
export function routeEdge(a, b) {
  return buildRoute(edgeShape(a, b));
}

/**
 * Route every wire of a graph together. Wires that share a side of a card are spread along it
 * (sorted by where they are heading), so fan-out branches leave on separate lanes instead of
 * bunching on the centre port. Returns Map<edgeId, points[]>.
 */
export function routeGraphEdges(nodes, edges) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const shapes = [];
  const sides = new Map(); // `${nodeId}|${side}` -> [{ i, end, key }]
  const attach = (nodeId, side, entry) => {
    const k = `${nodeId}|${side}`;
    if (!sides.has(k)) sides.set(k, []);
    sides.get(k).push(entry);
  };
  edges.forEach((e, i) => {
    const a = nodeMap.get(e.from);
    const b = nodeMap.get(e.to);
    if (!a || !b || a === b) return;
    const shape = edgeShape(a, b);
    shapes[i] = shape;
    const vertSide = (side) => side === "e" || side === "w";
    attach(a.id, shape.aSide, { i, end: "a", key: vertSide(shape.aSide) ? shape.B.cy : shape.B.cx });
    attach(b.id, shape.bSide, { i, end: "b", key: vertSide(shape.bSide) ? shape.A.cy : shape.A.cx });
  });
  const offs = new Map(); // `${i}|a` / `${i}|b` -> offset
  for (const [k, list] of sides) {
    if (list.length < 2) continue;
    const side = k.slice(k.lastIndexOf("|") + 1);
    const vert = side === "e" || side === "w";
    const step = vert ? Math.min(SLOT_V, (NODE_H - 28) / (list.length - 1)) : Math.min(SLOT_H, (NODE_W - 44) / (list.length - 1));
    list.sort((p, q) => p.key - q.key || p.i - q.i);
    list.forEach((entry, idx) => offs.set(`${entry.i}|${entry.end}`, (idx - (list.length - 1) / 2) * step));
  }
  const out = new Map();
  edges.forEach((e, i) => {
    if (!shapes[i]) return;
    out.set(e.id, buildRoute(shapes[i], offs.get(`${i}|a`) || 0, offs.get(`${i}|b`) || 0));
  });
  return out;
}

export function edgePathD(pts) {
  const f = (n) => n.toFixed(1);
  let d = `M ${f(pts[0].x)} ${f(pts[0].y)}`;
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i];
    const prev = pts[i - 1];
    const next = pts[i + 1];
    if (!next) {
      d += ` L ${f(p.x)} ${f(p.y)}`;
      break;
    }
    const inLen = Math.hypot(p.x - prev.x, p.y - prev.y) || 1;
    const outLen = Math.hypot(next.x - p.x, next.y - p.y) || 1;
    const r = Math.max(0, Math.min(EDGE_CORNER_R, inLen / 2, outLen / 2));
    const bx = p.x - ((p.x - prev.x) / inLen) * r;
    const by = p.y - ((p.y - prev.y) / inLen) * r;
    const ax = p.x + ((next.x - p.x) / outLen) * r;
    const ay = p.y + ((next.y - p.y) / outLen) * r;
    d += ` L ${f(bx)} ${f(by)} Q ${f(p.x)} ${f(p.y)} ${f(ax)} ${f(ay)}`;
  }
  return d;
}

function polySegments(pts) {
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    segs.push({ a, b, len: Math.hypot(b.x - a.x, b.y - a.y), horiz: Math.abs(b.y - a.y) < 0.5 });
  }
  return segs;
}

function samplePolyline(pts, t) {
  const segs = polySegments(pts);
  const total = segs.reduce((s, x) => s + x.len, 0);
  let dist = total * Math.max(0, Math.min(1, t));
  for (const s of segs) {
    if (dist <= s.len || s === segs[segs.length - 1]) {
      const f = s.len ? Math.min(1, dist / s.len) : 0;
      return { x: s.a.x + (s.b.x - s.a.x) * f, y: s.a.y + (s.b.y - s.a.y) * f };
    }
    dist -= s.len;
  }
  return pts[pts.length - 1];
}

export const labelWidth = (text) => Math.max(32, text.length * 6.3 + 12); // 10.5px mono caption
export const LABEL_ATTACH_GAP = 12; // a caption's centre is never further than this from its own wire

/** Distance from a point to the nearest segment of a polyline. */
export function distanceToPolyline(pts, p) {
  let best = Infinity;
  for (const s of polySegments(pts)) {
    const vx = s.b.x - s.a.x;
    const vy = s.b.y - s.a.y;
    const t = s.len ? Math.max(0, Math.min(1, ((p.x - s.a.x) * vx + (p.y - s.a.y) * vy) / (s.len * s.len))) : 0;
    best = Math.min(best, Math.hypot(p.x - (s.a.x + vx * t), p.y - (s.a.y + vy * t)));
  }
  return best;
}

/** Gap between a caption's box and its wire: 0 when the box touches or rides the wire. */
export function labelGap(pts, rect) {
  const inside = (p) => p.x >= rect.x1 && p.x <= rect.x2 && p.y >= rect.y1 && p.y <= rect.y2;
  const toRect = (p) => Math.hypot(Math.max(rect.x1 - p.x, 0, p.x - rect.x2), Math.max(rect.y1 - p.y, 0, p.y - rect.y2));
  let best = Infinity;
  for (const s of polySegments(pts)) {
    // Sample the leg densely: legs are axis-aligned and short, so this is exact to within a pixel.
    const n = Math.max(1, Math.ceil(s.len / 2));
    for (let i = 0; i <= n; i++) {
      const p = { x: s.a.x + ((s.b.x - s.a.x) * i) / n, y: s.a.y + ((s.b.y - s.a.y) * i) / n };
      if (inside(p)) return 0;
      best = Math.min(best, toRect(p));
    }
  }
  return best;
}

/**
 * Anchor-true caption placement. Every candidate rides its own wire or sits within
 * LABEL_ATTACH_GAP of it: on the wire along a roomy leg, `y - 12` above the arrow on a tight
 * horizontal span, or hugging a vertical leg. A caption that cannot fit anywhere is shortened
 * rather than floated away from its wire.
 */
export function placeLabel(pts, text, nodeRects, placed) {
  const segs = polySegments(pts)
    .filter((s) => s.len > 0.5)
    .sort((p, q) => q.len - p.len);
  const candsFor = (w) => {
    const cands = [];
    // Tier 1: ride a roomy leg, else sit `y - 12` above a horizontal span / hug a vertical leg.
    for (const s of segs) {
      const mx = (s.a.x + s.b.x) / 2;
      const my = (s.a.y + s.b.y) / 2;
      for (const t of [0.5, 0.64, 0.36, 0.76, 0.24]) {
        const px = s.a.x + (s.b.x - s.a.x) * t;
        const py = s.a.y + (s.b.y - s.a.y) * t;
        if (s.horiz ? s.len >= w + 22 : s.len >= LABEL_H + 22) cands.push({ x: px, y: py });
      }
      if (s.horiz) cands.push({ x: mx, y: my - LABEL_ATTACH_GAP }, { x: mx, y: my + LABEL_ATTACH_GAP });
      else cands.push({ x: s.a.x + w / 2 + 6, y: my }, { x: s.a.x - w / 2 - 6, y: my });
    }
    // Tier 2: the same attached slots, slid along each leg to find a gap between the cards.
    for (const s of segs) {
      for (const t of [0.75, 0.25, 0.95, 0.05]) {
        const px = s.a.x + (s.b.x - s.a.x) * t;
        const py = s.a.y + (s.b.y - s.a.y) * t;
        if (s.horiz) cands.push({ x: px, y: py - LABEL_ATTACH_GAP }, { x: px, y: py + LABEL_ATTACH_GAP });
        else cands.push({ x: s.a.x + w / 2 + 6, y: py }, { x: s.a.x - w / 2 - 6, y: py });
      }
    }
    return cands;
  };
  const rectOf = (c, w) => ({ x1: c.x - w / 2, x2: c.x + w / 2, y1: c.y - LABEL_H / 2, y2: c.y + LABEL_H / 2 });
  const hits = (r, list) => {
    const pad = { x1: r.x1 - 1, x2: r.x2 + 1, y1: r.y1 - 1, y2: r.y2 + 1 };
    return list.some((n) => rectsHit(pad, n));
  };
  const variants = [text];
  for (let len = text.length - 2; len >= 4; len -= 2) variants.push(`${text.slice(0, len - 1)}…`);
  for (const txt of variants) {
    const w = labelWidth(txt);
    for (const c of candsFor(w)) {
      const r = rectOf(c, w);
      if (hits(r, nodeRects) || hits(r, placed)) continue;
      return { ...c, rect: r, text: txt, w };
    }
  }
  // Last resort: stay on the wire. Prefer a slot clear of the cards even if two captions touch.
  const short = variants[variants.length - 1];
  const w = labelWidth(short);
  const cands = candsFor(w);
  const fb = cands.find((c) => !hits(rectOf(c, w), nodeRects)) || (segs[0] ? { x: (segs[0].a.x + segs[0].b.x) / 2, y: (segs[0].a.y + segs[0].b.y) / 2 } : { x: pts[0].x, y: pts[0].y });
  return { ...fb, rect: rectOf(fb, w), text: short, w };
}

// ---------------------------------------------------------------- whiteboard annotations

export const TEXT_CHAR_W = 7.25;
export const TEXT_LINE_H = 18;

/** Freehand ink palette. Amber is the default: red is reserved for failures and faults. */
export const INK_COLORS = { amber: "#e0a030", blue: "#4a90e2", green: "#3fae6f", red: "#e5534b" };
export const DEFAULT_INK = "amber";
export const inkColor = (name) => INK_COLORS[name] || INK_COLORS[DEFAULT_INK];

/** True when a list of selection items contains something the runtime executes (a component or a wire). */
export const touchesRuntime = (list) => (list || []).some((s) => s && (s.kind === "node" || s.kind === "edge"));

export const emptyAnnotations = () => ({ frames: [], texts: [], strokes: [] });

/**
 * Coerce anything (old saves, undefined, untrusted drafts) into a well-formed annotations object
 * with finite numeric geometry — the renderer interpolates these numbers straight into SVG.
 */
export function normalizeAnnotations(a) {
  return sanitizeAnnotations(a);
}

export function textBox(t) {
  const lines = String(t.text || "").split("\n");
  const w = Math.max(28, Math.max(...lines.map((l) => l.length)) * TEXT_CHAR_W + 10);
  const h = lines.length * TEXT_LINE_H + 6;
  return { x1: t.x - 5, y1: t.y - 3, x2: t.x - 5 + w, y2: t.y - 3 + h, w, h };
}

export function strokeBox(s) {
  const xs = s.points.map((p) => p[0]);
  const ys = s.points.map((p) => p[1]);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}

export const frameBox = (f) => ({ x1: f.x, y1: f.y, x2: f.x + f.w, y2: f.y + f.h });

/** Smooth ink: quadratic curves through the midpoints of the sampled polyline. */
export function strokePathD(points) {
  const f = (n) => n.toFixed(1);
  if (points.length < 2) return "";
  let d = `M ${f(points[0][0])} ${f(points[0][1])}`;
  if (points.length === 2) return `${d} L ${f(points[1][0])} ${f(points[1][1])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [nx, ny] = points[i + 1];
    d += ` Q ${f(x)} ${f(y)} ${f((x + nx) / 2)} ${f((y + ny) / 2)}`;
  }
  const last = points[points.length - 1];
  return `${d} L ${f(last[0])} ${f(last[1])}`;
}

/** Micro-badge shown above a node when a hop lands on it. */
export function microBadgeForHop(hop, { replay = false } = {}) {
  const a = String(hop.action || "").toUpperCase();
  const sql = String(hop.sql || "").trim().toUpperCase();
  const bad = hop.status === "error" || hop.status === "dropped";
  // A replayed evaluator trace never mutated the live workspace: name the operation instead of
  // claiming a live `+1 row`.
  const mut = (liveText, replayText) => ({ text: replay ? `Replay: ${replayText}` : liveText, tone: replay ? "cached" : "ok" });
  if (/DLQ/.test(a)) return { text: "DLQ", tone: "warn" };
  if (/FENCE/.test(a)) return { text: "FENCED", tone: "error" };
  if (/429|SHED|DENY/.test(a) || /429/.test(String(hop.detail || ""))) return { text: /DENY$/.test(a) && !/429/.test(String(hop.detail || "")) ? "DENY" : "429", tone: "warn" };
  if (/409/.test(a)) return { text: "409", tone: "warn" };
  if (/IDEMPOTENT|DEDUP/.test(a)) return { text: "DEDUP", tone: "cached" };
  if (/STAMPEDE/.test(a)) return { text: a.replace("STAMPEDE_", "×").toLowerCase() + " reads", tone: "error" };
  if (/MISS/.test(a)) return { text: "MISS", tone: "warn" };
  if (/\bHIT\b|_HIT|HIT_/.test(a) || hop.status === "cached") return { text: "HIT", tone: "cached" };
  if (/CRASH|DOWN|503|UNHANDLED/.test(a) || bad) return { text: /CRASH/.test(a) ? "CRASH" : "DOWN", tone: "error" };
  if (/^INSERT/.test(sql) || /^(INSERT|PERSIST|COMMIT|UPSERT|WRITE)/.test(a)) return mut("+1 row", "INSERT");
  if (/^UPDATE/.test(sql)) return mut("~1 row", "UPDATE");
  if (/^DELETE/.test(sql)) return mut("−1 row", "DELETE");
  if (/ENQUEUE|PUBLISH|XADD|INGEST/.test(a)) return mut("+1 msg", "ENQUEUE");
  if (/UPLOAD/.test(a)) return mut("+1 blob", "UPLOAD");
  if (/DONE/.test(a)) return { text: "DONE", tone: "ok" };
  return null;
}

/** True when a world-space box (the floating node bar) would sit on another component or a wire caption. */
export function barCovers(box, nodes, labelRects = []) {
  const hits = (r) => r.x1 < box.x2 && r.x2 > box.x1 && r.y1 < box.y2 && r.y2 > box.y1;
  return nodes.some((o) => hits({ x1: o.x, y1: o.y, x2: o.x + NODE_W, y2: o.y + NODE_H })) || labelRects.some(hits);
}

/** Breathing room around the node bar: a caption that merely kisses the bar still reads as covered. */
export const BAR_CLEARANCE = 4;
const growBox = (box, pad) => ({ x1: box.x1 - pad, y1: box.y1 - pad, x2: box.x2 + pad, y2: box.y2 + pad });

/** Overlap area of two `{ x1, y1, x2, y2 }` boxes (0 when they do not touch). */
const overlapArea = (a, b) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));

/**
 * Pure: where the floating action bar of a selected node goes. Everything is in WORLD coordinates.
 * `cx` is the preferred centre, `halfW` / `h` the bar size, `aboveY` / `belowY` the top edge of the
 * two slots, `lo` / `hi` the allowed centre range and `anchor` the node's own `{ x1, x2 }` span.
 *
 * Preference order: above (clear) → below (clear) → below, slid sideways until clear → above, slid
 * sideways until clear → whichever candidate hides least. A slid bar always keeps overlapping its
 * node, so it still reads as attached. Obstacles are the other cards and EVERY rendered wire caption.
 */
export function chooseBarPlacement({ cx, halfW, h, aboveY, belowY, lo = -Infinity, hi = Infinity, anchor = null, aboveOffStage = false, nodes = [], labelRects = [], pad = BAR_CLEARANCE }) {
  const obstacles = [...nodes.map((o) => ({ x1: o.x, y1: o.y, x2: o.x + NODE_W, y2: o.y + NODE_H })), ...labelRects];
  const boxAt = (c, top) => growBox({ x1: c - halfW, x2: c + halfW, y1: top, y2: top + h }, pad);
  const cost = (c, top) => obstacles.reduce((sum, o) => sum + overlapArea(boxAt(c, top), o), 0);
  const attached = (c) => !anchor || (c - halfW <= anchor.x2 - Math.min(40, halfW) && c + halfW >= anchor.x1 + Math.min(40, halfW));
  const inRange = (c) => (hi < lo ? c === cx : c >= lo && c <= hi);
  /** Centres that put the bar just left / right of something in this slot's band, nearest first. */
  const slides = (top) => {
    const band = boxAt(cx, top);
    const out = [];
    for (const o of obstacles) {
      if (o.y2 <= band.y1 || o.y1 >= band.y2) continue;
      out.push(o.x1 - pad - halfW - 1, o.x2 + pad + halfW + 1);
    }
    return out.filter((c) => inRange(c) && attached(c)).sort((a, b) => Math.abs(a - cx) - Math.abs(b - cx));
  };
  const tries = [];
  if (!aboveOffStage) tries.push({ side: "above", cx });
  tries.push({ side: "below", cx });
  for (const c of slides(belowY)) tries.push({ side: "below", cx: c });
  if (!aboveOffStage) for (const c of slides(aboveY)) tries.push({ side: "above", cx: c });
  let best = null;
  for (const t of tries) {
    const c = cost(t.cx, t.side === "above" ? aboveY : belowY);
    if (c === 0) return { ...t, cost: 0 };
    if (!best || c < best.cost) best = { ...t, cost: c };
  }
  return best;
}

/** Pure: how many LIVE requests each node received in a batch of traces — Map<nodeId, count>. */
export function liveHitDelta(traces, hasNode = () => true) {
  const out = new Map();
  for (const t of traces || []) {
    for (const hop of t?.hops || []) {
      if (hop?.toId && hasNode(hop.toId)) out.set(hop.toId, (out.get(hop.toId) || 0) + 1);
    }
  }
  return out;
}

/** Pure: a lingering challenge FAIL mark is cleared by a passing live trace that runs through its node. */
export function shouldClearFailMark(failNodeId, traces) {
  if (!failNodeId) return false;
  return (traces || []).some((t) => tracePassed(t) && (t.hops || []).some((h) => h.toId === failNodeId || h.fromId === failNodeId));
}

/**
 * Pure: what a Space key event should do, given where focus is.
 *  - `onControl`: focus is on a button / link / other interactive control (tool pill, zoom, dock…)
 *  - `onStage`:   focus is on the page body, the SVG canvas, or inside the stage host
 *  - `panned`:    this Space hold has already been used for a pan drag
 * A focused control keeps its native Space activation unless the hold became a real pan.
 */
export function spaceKeyPolicy({ onControl = false, onStage = false, panned = false } = {}) {
  const bare = onStage && !onControl; // nothing to activate: Space is purely the pan modifier
  return {
    suppressKeydown: bare || (onControl && panned),
    suppressKeyup: bare || panned,
    blurAfterPan: panned && !bare,
  };
}

/** How far above the comet its action pill rides (`y - 26`): above a static wire caption's `y - 12` band. */
export const ACTION_PILL_LIFT = 26;
/** The lift used for a hop whose path runs right under a caption: the pill's bottom clears the caption's top. */
export const ACTION_PILL_LIFT_CLEAR = LABEL_ATTACH_GAP + LABEL_H / 2 + 10 + 3;

/**
 * Pure: the lift for one hop's action pill. Decided once per hop (never per frame, so the pill
 * glides without hopping): the standard lift, unless the 20px-tall pill would brush a static wire
 * caption somewhere along the route — then it rides high enough to pass cleanly above it.
 */
export function actionPillLift(pts, pillW, labelRects = []) {
  if (!pts || pts.length < 2 || !labelRects.length) return ACTION_PILL_LIFT;
  const hitsAt = (lift) => {
    for (let i = 0; i <= 24; i++) {
      const p = samplePolyline(pts, i / 24);
      const box = { x1: p.x - pillW / 2, x2: p.x + pillW / 2, y1: p.y - lift - 10, y2: p.y - lift + 10 };
      if (labelRects.some((r) => rectsHit(box, r))) return true;
    }
    return false;
  };
  return hitsAt(ACTION_PILL_LIFT) && !hitsAt(ACTION_PILL_LIFT_CLEAR) ? ACTION_PILL_LIFT_CLEAR : ACTION_PILL_LIFT;
}

/** True when a hop shows its target was down inside the run that produced the trace. */
const hopShowsTargetDown = (hop) => (hop.status === "error" || hop.status === "dropped") && /CRASH|DOWN|OFFLINE|UNREACHABLE/.test(String(hop.action || "").toUpperCase());

const toneOf = (status) => (status === "error" || status === "dropped" ? "error" : status === "warn" ? "warn" : status === "cached" ? "cached" : "ok");
const normWords = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Chrome-free part of the stage, in screen px: clear of the 88px component rail (left), the tool
 * pill (top), the live request dock (bottom) and a small right gutter.
 */
export const SAFE_INSETS = { left: 96, right: 24, top: 74, bottom: 76 };

export function safeViewRect(rect, ins = SAFE_INSETS) {
  const left = ins.left;
  const top = ins.top;
  return { left, top, right: Math.max(left + 160, rect.width - ins.right), bottom: Math.max(top + 160, rect.height - ins.bottom) };
}

/**
 * Pure zoom-to-fit: scale + pan that centre a world-space bounding box inside the safe rect, so
 * nothing lands behind the left rail, the top tool pill or the bottom dock. `bounds` null = empty board.
 */
export function computeFitView(rect, bounds, ins = SAFE_INSETS) {
  const safe = safeViewRect(rect, ins);
  const availW = safe.right - safe.left;
  const availH = safe.bottom - safe.top;
  if (!bounds) return { zoom: 1, pan: { x: safe.left + 24, y: safe.top + 24 }, safe };
  const bw = Math.max(1, bounds.x2 - bounds.x1);
  const bh = Math.max(1, bounds.y2 - bounds.y1);
  // Capped at 112% so a small board is never blown up; a typical level opens at ~100%.
  const zoom = Math.min(1.12, Math.max(0.3, Math.min(availW / bw, availH / bh)));
  return {
    zoom,
    pan: { x: safe.left + (availW - bw * zoom) / 2 - bounds.x1 * zoom, y: safe.top + (availH - bh * zoom) / 2 - bounds.y1 * zoom },
    safe,
  };
}

/** World-space bounding box of a set of node cards (incl. the badge / fault-pill halo above and below). */
export function nodesBounds(nodes) {
  if (!nodes?.length) return null;
  return {
    x1: Math.min(...nodes.map((n) => n.x)),
    y1: Math.min(...nodes.map((n) => n.y)) - 26,
    x2: Math.max(...nodes.map((n) => n.x)) + NODE_W,
    y2: Math.max(...nodes.map((n) => n.y)) + NODE_H + 26,
  };
}

/**
 * Pure placement for a pattern stamp: the offset that drops a `w × h` block onto a clear area,
 * preferring the row below the existing diagram, aligned with its left edge. Snapped to the grid.
 */
export function stampOrigin(nodes, fallback = { x: 48, y: 96 }) {
  const b = nodesBounds(nodes);
  if (!b) return { x: snap(fallback.x), y: snap(fallback.y) };
  return { x: snap(b.x1), y: snap(b.y2 + 34) };
}

/**
 * Pure: turn a pattern stamp ({ nodes: [{ key, type, label, note, dx, dy, config }], edges: [{ from, to, label }] })
 * into fresh graph nodes + edges with unique ids, placed on a clear area of `graph`.
 */
export function instantiateStamp(pattern, graph = { nodes: [], edges: [] }) {
  const origin = stampOrigin(graph.nodes || []);
  const taken = new Set((graph.nodes || []).map((n) => n.id));
  const takenEdges = new Set((graph.edges || []).map((e) => e.id));
  const uid = (prefix, set) => {
    let id = newId(prefix);
    while (set.has(id)) id = newId(prefix);
    set.add(id);
    return id;
  };
  const idMap = new Map();
  const nodes = (pattern?.nodes || [])
    .filter((p) => NODE_TYPE_MAP.has(p.type))
    .map((p) => {
      const meta = NODE_TYPE_MAP.get(p.type);
      const id = uid(p.type, taken);
      idMap.set(p.key, id);
      return {
        id,
        type: p.type,
        label: p.label || meta.defaultTitle,
        note: p.note || meta.defaultNote,
        x: snap(origin.x + (p.dx || 0)),
        y: snap(origin.y + (p.dy || 0)),
        config: { ...JSON.parse(JSON.stringify(meta.defaultConfig || {})), ...JSON.parse(JSON.stringify(p.config || {})) },
      };
    });
  const edges = (pattern?.edges || [])
    .filter((e) => idMap.has(e.from) && idMap.has(e.to))
    .map((e) => ({ id: uid("e", takenEdges), from: idMap.get(e.from), to: idMap.get(e.to), label: e.label || "" }));
  return { nodes, edges, origin };
}

export const TOOLS = ["select", "hand", "connect", "frame", "text", "pen"];
const MOVABLE = new Set(["node", "frame", "text", "stroke"]);
const SVG_NS = "http://www.w3.org/2000/svg";

export class InteractiveCanvas {
  constructor({ svgEl, hostEl, nodeBarEl, calloutEl, onSelect, onActivate, onGraphChange, onModeChange, onViewChange, onPacketLand, nodeDefaults }) {
    this.svg = svgEl;
    this.host = hostEl;
    this.nodeBarEl = nodeBarEl;
    this.calloutEl = calloutEl;
    this.viewportEl = svgEl.querySelector("#viewport-group");
    this.framesLayer = svgEl.querySelector("#frames-layer");
    this.edgesLayer = svgEl.querySelector("#edges-layer");
    this.nodesLayer = svgEl.querySelector("#nodes-layer");
    this.labelsLayer = svgEl.querySelector("#edge-labels-layer");
    this.annotLayer = svgEl.querySelector("#annot-layer");
    this.overlayLayer = svgEl.querySelector("#overlay-layer");
    this.packetsLayer = svgEl.querySelector("#packets-layer");
    this.fxLayer = svgEl.querySelector("#fx-layer");
    this.onSelect = onSelect;
    this.onActivate = onActivate;
    this.onGraphChange = onGraphChange;
    this.onModeChange = onModeChange;
    this.onViewChange = onViewChange;
    this.onPacketLand = onPacketLand;
    this.nodeDefaults = nodeDefaults || null; // (type, graph) -> { config?, label?, note? } level-aware overrides

    this.graph = { nodes: [], edges: [] };
    this.annotations = emptyAnnotations(); // non-runtime whiteboard marks: frames, text notes, ink
    this.liveState = null;
    this.sel = []; // [{ kind: "node"|"edge"|"frame"|"text"|"stroke", id }]
    this.mode = "select";
    this.connectFromId = null;
    this.pan = { x: 96, y: 80 };
    this.zoom = 1;
    this.drag = null; // group move
    this.panDrag = null;
    this.wire = null; // live port-drag rubber band
    this.marquee = null; // rubber-band selection rectangle
    this.draw = null; // frame / pen stroke being drawn
    this.resize = null; // frame resize
    this.spaceHeld = false;
    this.routedEdges = new Map();
    this.labelPos = new Map(); // edgeId -> placed caption (for tests / export)
    this.placedLabels = [];
    this.nodeRects = [];
    this.activeEdges = new Map(); // edgeId -> active packet count
    this.pulses = new Map(); // nodeId -> tone
    this.hitCounts = new Map(); // nodeId -> LIVE requests landed (never replays)
    this.badgeStacks = new Map();
    this.replayDown = new Set(); // nodes shown as crashed because the replayed isolated run crashed them
    this.failNodeId = null; // node that broke the last challenge run: stays marked until an edit / re-run
    this.penColor = DEFAULT_INK;
    this.panned = false; // a Space-drag pan happened during the current Space hold
    this.spot = null; // { nodeId, edgeId, tone }
    this.callout = null; // { nodeId, title, text, tone }
    this.editor = null; // { el, kind: "node"|"frame"|"text", id, finish }
    this.animToken = 0;
    this.hoverTargetId = null; // Arrow tool (click-click): the candidate target under the pointer
    this.insets = { ...SAFE_INSETS };

    this.bindEvents();
  }

  // ---------------------------------------------------------------- state setters

  /** The single selected item, or null when nothing / several things are selected. */
  get selected() {
    return this.sel.length === 1 ? this.sel[0] : null;
  }

  setGraph(graph, liveState = null, annotations = undefined) {
    this.graph = graph;
    // Geometry goes straight into SVG attributes: it is always a real, finite, clamped number.
    for (const n of Array.isArray(graph?.nodes) ? graph.nodes : []) {
      n.x = finiteNum(n.x);
      n.y = finiteNum(n.y);
    }
    if (annotations !== undefined) this.annotations = normalizeAnnotations(annotations);
    if (liveState) this.liveState = liveState;
    this.closeEditor(false);
    this.sel = this.sel.filter((s) => this.itemOf(s));
    this.render();
  }

  setLiveState(liveState) {
    this.liveState = liveState;
    this.render();
  }

  setMode(mode, fromId = null) {
    if (!TOOLS.includes(mode)) mode = "select";
    this.mode = mode;
    this.connectFromId = mode === "connect" ? fromId : null;
    this.hoverTargetId = null;
    for (const t of TOOLS) this.svg.classList.toggle(`mode-${t}`, t === mode);
    this.onModeChange?.(mode, this.connectFromId);
    this.render();
  }

  isSel(kind, id) {
    return this.sel.some((s) => s.kind === kind && s.id === id);
  }

  setSelection(list, { silent = false } = {}) {
    const next = (list || []).filter(Boolean);
    const key = (l) => l.map((s) => `${s.kind}:${s.id}`).join("|");
    const same = key(next) === key(this.sel);
    this.sel = next;
    if (!same && !silent) this.onSelect?.(this.selected, this.sel);
    this.render();
  }

  setSelected(sel, opts = {}) {
    this.setSelection(sel ? [sel] : [], opts);
  }

  selectAll() {
    const a = this.annotations;
    this.setSelection([
      ...this.graph.nodes.map((n) => ({ kind: "node", id: n.id })),
      ...a.frames.map((f) => ({ kind: "frame", id: f.id })),
      ...a.texts.map((t) => ({ kind: "text", id: t.id })),
      ...a.strokes.map((s) => ({ kind: "stroke", id: s.id })),
    ]);
    return this.sel.length;
  }

  toggleSketch() {
    return this.svg.classList.toggle("sketch-on");
  }

  nodeById(id) {
    return this.graph.nodes.find((n) => n.id === id) || null;
  }

  itemOf(s) {
    if (!s) return null;
    if (s.kind === "node") return this.nodeById(s.id);
    if (s.kind === "edge") return this.graph.edges.find((e) => e.id === s.id) || null;
    if (s.kind === "frame") return this.annotations.frames.find((f) => f.id === s.id) || null;
    if (s.kind === "text") return this.annotations.texts.find((t) => t.id === s.id) || null;
    if (s.kind === "stroke") return this.annotations.strokes.find((t) => t.id === s.id) || null;
    return null;
  }

  boxOf(s) {
    const it = this.itemOf(s);
    if (!it) return null;
    if (s.kind === "node") return nodeRect(it);
    if (s.kind === "frame") return frameBox(it);
    if (s.kind === "text") return textBox(it);
    if (s.kind === "stroke") return strokeBox(it);
    return null;
  }

  faultOf(id) {
    return this.liveState?.nodes?.[id]?.fault || null;
  }

  // ---------------------------------------------------------------- view

  emitView() {
    this.onViewChange?.(this.zoom);
  }

  /** World-space bounding box of everything on the board (nodes + annotations), or null if empty. */
  contentBounds() {
    const boxes = [
      ...this.graph.nodes.map((n) => ({ x1: n.x, y1: n.y - 26, x2: n.x + NODE_W, y2: n.y + NODE_H + 26 })),
      ...this.annotations.frames.map((f) => ({ x1: f.x, y1: f.y - 24, x2: f.x + f.w, y2: f.y + f.h })),
      ...this.annotations.texts.map(textBox),
      ...this.annotations.strokes.map(strokeBox),
    ];
    if (!boxes.length) return null;
    return {
      x1: Math.min(...boxes.map((b) => b.x1)),
      y1: Math.min(...boxes.map((b) => b.y1)),
      x2: Math.max(...boxes.map((b) => b.x2)),
      y2: Math.max(...boxes.map((b) => b.y2)),
    };
  }

  /** Zoom to fit everything (Excalidraw ⇧1), centred inside the chrome-free safe rect. */
  fitToView() {
    const rect = this.svg.getBoundingClientRect();
    const fit = computeFitView(rect, this.contentBounds(), this.insets);
    this.panToken = (this.panToken || 0) + 1;
    this.zoom = fit.zoom;
    this.pan = { ...fit.pan };
    this.applyTransform();
    this.emitView();
  }

  zoomBy(factor, clientX = null, clientY = null) {
    const rect = this.svg.getBoundingClientRect();
    const mx = clientX == null ? rect.width / 2 : clientX - rect.left;
    const my = clientY == null ? rect.height / 2 : clientY - rect.top;
    const nextZoom = Math.min(3, Math.max(0.2, this.zoom * factor));
    const ratio = nextZoom / this.zoom;
    this.pan.x = mx - (mx - this.pan.x) * ratio;
    this.pan.y = my - (my - this.pan.y) * ratio;
    this.zoom = nextZoom;
    this.panToken = (this.panToken || 0) + 1;
    this.applyTransform();
    this.emitView();
  }

  /** Reset to 100% (Excalidraw ⌘0). */
  resetZoom() {
    this.zoomBy(1 / this.zoom);
  }

  /**
   * Smoothly bring a node into the chrome-free safe rect with the SMALLEST pan that does it.
   * A node already inside the safe rect never moves the board, so the learner's framing (and the
   * zoom-to-fit layout) survives Locate / Watch-it-fail.
   */
  focusNode(id) {
    const n = this.nodeById(id);
    if (!n) return;
    const safe = safeViewRect(this.svg.getBoundingClientRect(), this.insets);
    const sx = this.pan.x + n.x * this.zoom;
    const sy = this.pan.y + n.y * this.zoom;
    const w = NODE_W * this.zoom;
    const h = NODE_H * this.zoom;
    const shift = (lo, hi, a, size) => (size > hi - lo ? (lo + hi) / 2 - (a + size / 2) : a < lo ? lo - a : a + size > hi ? hi - (a + size) : 0);
    const dx = shift(safe.left, safe.right, sx, w);
    const dy = shift(safe.top, safe.bottom, sy, h);
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    const from = { ...this.pan };
    const tx = from.x + dx;
    const ty = from.y + dy;
    const start = performance.now();
    const token = (this.panToken = (this.panToken || 0) + 1);
    const step = (now) => {
      if (token !== this.panToken) return;
      const t = Math.min(1, (now - start) / 320);
      const e = 1 - Math.pow(1 - t, 3);
      this.pan.x = from.x + (tx - from.x) * e;
      this.pan.y = from.y + (ty - from.y) * e;
      this.applyTransform();
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  applyTransform() {
    this.viewportEl.setAttribute("transform", `translate(${this.pan.x.toFixed(1)}, ${this.pan.y.toFixed(1)}) scale(${this.zoom.toFixed(3)})`);
    this.positionOverlays();
  }

  clientToWorld(clientX, clientY) {
    const rect = this.svg.getBoundingClientRect();
    return { x: (clientX - rect.left - this.pan.x) / this.zoom, y: (clientY - rect.top - this.pan.y) / this.zoom };
  }

  nodeAt(pt, pad = 4) {
    for (let i = this.graph.nodes.length - 1; i >= 0; i--) {
      const n = this.graph.nodes[i];
      if (pt.x >= n.x - pad && pt.x <= n.x + NODE_W + pad && pt.y >= n.y - pad && pt.y <= n.y + NODE_H + pad) return n;
    }
    return null;
  }

  // ---------------------------------------------------------------- graph mutations

  changed(reason) {
    this.onGraphChange?.(this.graph, reason, this.annotations);
  }

  /** A snapped spot near `origin` (or the visible centre) that overlaps no existing card. */
  findFreeSpot(origin = null) {
    const rect = this.svg.getBoundingClientRect();
    const ins = this.insets;
    const base =
      origin ||
      this.clientToWorld(rect.left + ins.left + (rect.width - ins.left - ins.right) / 2 - (NODE_W * this.zoom) / 2, rect.top + ins.top + (rect.height - ins.top - ins.bottom) / 2 - (NODE_H * this.zoom) / 2);
    const free = (x, y) => !this.graph.nodes.some((n) => x < n.x + NODE_W + 24 && x + NODE_W + 24 > n.x && y < n.y + NODE_H + 24 && y + NODE_H + 24 > n.y);
    const stepX = NODE_W + 36;
    const stepY = NODE_H + 36;
    for (let ring = 0; ring < 9; ring++) {
      for (let dy = -ring; dy <= ring; dy++) {
        for (let dx = -ring; dx <= ring; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
          const x = snap(base.x + dx * stepX);
          const y = snap(base.y + dy * stepY);
          if (free(x, y)) return { x, y };
        }
      }
    }
    return { x: snap(base.x), y: snap(base.y) };
  }

  addNode(type, worldPos = null) {
    const meta = NODE_TYPE_MAP.get(type);
    if (!meta) return null;
    const pos = worldPos ? { x: snap(worldPos.x - NODE_W / 2), y: snap(worldPos.y - NODE_H / 2) } : this.findFreeSpot();
    // Level-aware defaults (schema + seed for a SQLite node, the level's worker / service role…)
    // so a component dropped on an empty board runs on the first Send.
    const lvl = this.nodeDefaults?.(type, this.graph) || null;
    const node = {
      id: newId(type),
      type,
      label: lvl?.label || meta.defaultTitle,
      note: lvl?.note || meta.defaultNote,
      x: pos.x,
      y: pos.y,
      config: { ...JSON.parse(JSON.stringify(meta.defaultConfig || {})), ...JSON.parse(JSON.stringify(lvl?.config || {})) },
    };
    this.lastAddLevelAware = lvl?.summary || null;
    this.graph.nodes.push(node);
    this.changed("add");
    this.setSelected({ kind: "node", id: node.id });
    return node;
  }

  /**
   * Clone items in place (offset by dx/dy). Nodes keep their wires: wires between two cloned
   * nodes are cloned between the copies; wires to the outside world are cloned too.
   * Returns the selection list for the clones.
   */
  cloneItems(list, dx = 0, dy = 0) {
    const idMap = new Map();
    const out = [];
    const copy = (x) => JSON.parse(JSON.stringify(x));
    for (const s of list) {
      const src = this.itemOf(s);
      if (!src) continue;
      if (s.kind === "node") {
        const c = { ...copy(src), id: newId(src.type), x: src.x + dx, y: src.y + dy, label: /\d+$/.test(src.label) ? src.label.replace(/\d+$/, (d) => String(Number(d) + 1)) : `${src.label} 2` };
        this.graph.nodes.push(c);
        idMap.set(src.id, c.id);
        out.push({ kind: "node", id: c.id });
      } else if (s.kind === "frame") {
        const c = { ...copy(src), id: newId("frame"), x: src.x + dx, y: src.y + dy };
        this.annotations.frames.push(c);
        out.push({ kind: "frame", id: c.id });
      } else if (s.kind === "text") {
        const c = { ...copy(src), id: newId("text"), x: src.x + dx, y: src.y + dy };
        this.annotations.texts.push(c);
        out.push({ kind: "text", id: c.id });
      } else if (s.kind === "stroke") {
        const c = { ...copy(src), id: newId("ink"), points: src.points.map(([x, y]) => [x + dx, y + dy]) };
        this.annotations.strokes.push(c);
        out.push({ kind: "stroke", id: c.id });
      }
    }
    for (const e of [...this.graph.edges]) {
      const f = idMap.get(e.from);
      const t = idMap.get(e.to);
      if (f && t) this.graph.edges.push({ ...e, id: newId("e"), from: f, to: t });
      else if (f && e.to !== e.from) this.graph.edges.push({ ...e, id: newId("e"), from: f });
      else if (t && e.to !== e.from) this.graph.edges.push({ ...e, id: newId("e"), to: t });
    }
    return out;
  }

  /** ⌘D: duplicate the whole selection (one node lands in a free slot; a group is offset together). */
  duplicateSelection() {
    const list = this.sel.filter((s) => MOVABLE.has(s.kind) && this.itemOf(s));
    if (!list.length) return [];
    let dx = 36;
    let dy = 36;
    if (list.length === 1 && list[0].kind === "node") {
      const src = this.nodeById(list[0].id);
      const pos = this.findFreeSpot({ x: src.x, y: src.y + NODE_H + 36 });
      dx = pos.x - src.x;
      dy = pos.y - src.y;
    }
    const clones = this.cloneItems(list, dx, dy);
    // Duplicating only frames / notes / ink is a whiteboard edit: the runtime never hears about it.
    this.changed(touchesRuntime(clones) ? "duplicate" : "annotate");
    this.setSelection(clones);
    return clones;
  }

  duplicateNode(id) {
    this.setSelection([{ kind: "node", id }], { silent: true });
    const clones = this.duplicateSelection();
    return clones.length ? this.nodeById(clones[0].id) : null;
  }

  deleteSelected() {
    const list = this.sel.filter((s) => this.itemOf(s));
    if (!list.length) return false;
    const ids = (kind) => new Set(list.filter((s) => s.kind === kind).map((s) => s.id));
    const nodeIds = ids("node");
    const edgeIds = ids("edge");
    const frameIds = ids("frame");
    const textIds = ids("text");
    const strokeIds = ids("stroke");
    this.graph.nodes = this.graph.nodes.filter((n) => !nodeIds.has(n.id));
    this.graph.edges = this.graph.edges.filter((e) => !edgeIds.has(e.id) && !nodeIds.has(e.from) && !nodeIds.has(e.to));
    const a = this.annotations;
    a.frames = a.frames.filter((f) => !frameIds.has(f.id));
    a.texts = a.texts.filter((t) => !textIds.has(t.id));
    a.strokes = a.strokes.filter((s) => !strokeIds.has(s.id));
    if (this.spot) this.clearSpotlight();
    this.changed(nodeIds.size || edgeIds.size ? "delete" : "annotate-delete");
    this.setSelection([]);
    return true;
  }

  addEdge(fromId, toId) {
    if (fromId === toId) return null;
    // Both ends must still exist: undoing a node mid-wiring must never leave a dangling wire.
    const from = this.nodeById(fromId);
    const to = this.nodeById(toId);
    if (!from || !to) return null;
    if (this.graph.edges.some((e) => e.from === fromId && e.to === toId)) return null;
    const edge = { id: newId("e"), from: fromId, to: toId, label: defaultEdgeLabel(from, to) };
    // Layering verdict for the wire just drawn (the app surfaces an anti-pattern as a gentle toast).
    this.lastConnection = describeConnection(from.type, to.type);
    this.graph.edges.push(edge);
    this.changed("connect");
    this.setSelected({ kind: "edge", id: edge.id });
    return edge;
  }

  /**
   * Drop a pre-wired sub-architecture (a Backpack pattern stamp) onto a clear area of the board.
   * Ids are regenerated, so the same stamp can be dropped any number of times; one undo removes it.
   */
  stampPattern(pattern) {
    const fresh = instantiateStamp(pattern, this.graph);
    if (!fresh.nodes.length) return null;
    this.graph.nodes.push(...fresh.nodes);
    this.graph.edges.push(...fresh.edges);
    this.changed("stamp");
    this.setSelection(fresh.nodes.map((n) => ({ kind: "node", id: n.id })));
    return fresh;
  }

  /** The hint to show while wiring: { targetId, valid, roleHint, reason } or null. */
  wireHint() {
    const fromId = this.wire?.fromId || (this.mode === "connect" ? this.connectFromId : null);
    const targetId = this.wire ? this.wire.hoverId : this.hoverTargetId;
    if (!fromId || !targetId || fromId === targetId) return null;
    const a = this.nodeById(fromId);
    const b = this.nodeById(targetId);
    if (!a || !b) return null;
    return { targetId, ...describeConnection(a.type, b.type) };
  }

  addFrame({ x, y, w, h, label = "Zone" }) {
    const frame = { id: newId("frame"), x: snap(x), y: snap(y), w: Math.max(72, snap(w)), h: Math.max(48, snap(h)), label, style: "dashed" };
    this.annotations.frames.push(frame);
    this.changed("annotate");
    this.setSelected({ kind: "frame", id: frame.id });
    return frame;
  }

  addText(worldPos, text = "") {
    const note = { id: newId("text"), x: Math.round(worldPos.x), y: Math.round(worldPos.y - TEXT_LINE_H / 2), text };
    this.annotations.texts.push(note);
    if (text) this.changed("annotate");
    this.setSelected({ kind: "text", id: note.id });
    return note;
  }

  /** Movable items for a drag / nudge: the selection plus everything sitting inside a selected frame. */
  moveSet() {
    const out = new Map();
    const put = (s) => out.set(`${s.kind}:${s.id}`, s);
    for (const s of this.sel) if (MOVABLE.has(s.kind) && this.itemOf(s)) put(s);
    for (const s of this.sel) {
      if (s.kind !== "frame") continue;
      const fb = this.boxOf(s);
      if (!fb) continue;
      const inside = (b) => b && (b.x1 + b.x2) / 2 >= fb.x1 && (b.x1 + b.x2) / 2 <= fb.x2 && (b.y1 + b.y2) / 2 >= fb.y1 && (b.y1 + b.y2) / 2 <= fb.y2;
      for (const n of this.graph.nodes) if (inside(nodeRect(n))) put({ kind: "node", id: n.id });
      for (const t of this.annotations.texts) if (inside(textBox(t))) put({ kind: "text", id: t.id });
      for (const k of this.annotations.strokes) if (inside(strokeBox(k))) put({ kind: "stroke", id: k.id });
    }
    return [...out.values()];
  }

  /** Snapshot original positions so a drag applies one shared delta to every item. */
  originsOf(list) {
    return list
      .map((s) => {
        const it = this.itemOf(s);
        if (!it) return null;
        return s.kind === "stroke" ? { ...s, pts: it.points.map((p) => [p[0], p[1]]) } : { ...s, ox: it.x, oy: it.y };
      })
      .filter(Boolean);
  }

  applyDelta(origins, dx, dy) {
    for (const o of origins) {
      const it = this.itemOf(o);
      if (!it) continue;
      if (o.kind === "stroke") it.points = o.pts.map(([x, y]) => [x + dx, y + dy]);
      else {
        it.x = o.ox + dx;
        it.y = o.oy + dy;
      }
    }
  }

  nudgeSelected(dx, dy) {
    const list = this.moveSet();
    if (!list.length) return false;
    this.applyDelta(this.originsOf(list), dx, dy);
    this.render();
    this.changed(touchesRuntime(list) ? "nudge" : "annotate-nudge");
    return true;
  }

  // ---------------------------------------------------------------- inline editors (rename / text notes)

  openEditor({ el, kind, id, commit }) {
    this.closeEditor(true);
    this.host.appendChild(el);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      const value = el.value;
      el.remove();
      this.editor = null;
      commit(ok, value);
      this.render();
    };
    this.editor = { el, kind, id, finish };
    this.positionOverlays();
    el.focus();
    if (kind !== "text") el.select();
    el.addEventListener("blur", () => finish(true));
    this.render();
    return finish;
  }

  closeEditor(commit = true) {
    this.editor?.finish(commit);
  }

  cancelRename() {
    this.closeEditor(false);
  }

  startRename(id) {
    const n = this.nodeById(id);
    if (!n) return;
    const input = document.createElement("input");
    input.className = "node-rename-input";
    input.value = n.label;
    input.setAttribute("aria-label", "Rename component");
    input.maxLength = 40;
    const finish = this.openEditor({
      el: input,
      kind: "node",
      id,
      commit: (ok, value) => {
        const val = value.trim();
        if (ok && val && val !== n.label) {
          n.label = val;
          this.changed("rename");
        }
      },
    });
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") finish(true);
      else if (ev.key === "Escape") finish(false);
    });
  }

  startFrameRename(id) {
    const f = this.annotations.frames.find((x) => x.id === id);
    if (!f) return;
    const input = document.createElement("input");
    input.className = "node-rename-input frame-rename-input";
    input.value = f.label || "";
    input.placeholder = "VPC, US-East, Read Path…";
    input.setAttribute("aria-label", "Rename zone frame");
    input.maxLength = 40;
    const finish = this.openEditor({
      el: input,
      kind: "frame",
      id,
      commit: (ok, value) => {
        const val = value.trim();
        if (ok && val && val !== f.label) {
          f.label = val;
          this.changed("annotate");
        }
      },
    });
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") finish(true);
      else if (ev.key === "Escape") finish(false);
    });
  }

  /** Inline-edit a text note. Enter adds a line (as in Excalidraw); Esc, ⌘↵ or clicking away commits. */
  editText(id, isNew = false) {
    const t = this.annotations.texts.find((x) => x.id === id);
    if (!t) return;
    const ta = document.createElement("textarea");
    ta.className = "canvas-text-input";
    ta.value = t.text;
    ta.spellcheck = false;
    ta.placeholder = "Note: 10k QPS × 2 KB ≈ 20 MB/s";
    ta.setAttribute("aria-label", "Text note");
    const finish = this.openEditor({
      el: ta,
      kind: "text",
      id,
      commit: (ok, value) => {
        const val = String(value).replace(/\s+$/, "");
        if (!val || (!ok && isNew)) {
          if (!val || isNew) {
            this.annotations.texts = this.annotations.texts.filter((x) => x.id !== id);
            const had = this.sel.length;
            this.sel = this.sel.filter((s) => !(s.kind === "text" && s.id === id));
            if (had !== this.sel.length) this.onSelect?.(this.selected, this.sel);
            if (!isNew) this.changed("annotate-delete");
          }
          return;
        }
        if (ok && (val !== t.text || isNew)) {
          t.text = val;
          this.changed("annotate");
        }
      },
    });
    ta.addEventListener("input", () => this.positionOverlays());
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Escape" || (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey))) {
        ev.preventDefault();
        finish(true);
      }
    });
  }

  // ---------------------------------------------------------------- spotlight + callout

  setSpotlight({ nodeId = null, edgeId = null, tone = "info", title = "", text = "" } = {}) {
    this.spot = { nodeId, edgeId, tone };
    this.callout = nodeId && (title || text) ? { nodeId, title, text, tone } : null;
    this.render();
  }

  clearSpotlight() {
    if (!this.spot && !this.callout) return;
    this.spot = null;
    this.callout = null;
    this.render();
  }

  positionOverlays() {
    const scr = (n) => ({ x: this.pan.x + n.x * this.zoom, y: this.pan.y + n.y * this.zoom, w: NODE_W * this.zoom, h: NODE_H * this.zoom });
    // Contextual node action bar (single selected component only)
    const bar = this.nodeBarEl;
    let barBelow = false;
    if (bar) {
      const n = this.selected?.kind === "node" ? this.nodeById(this.selected.id) : null;
      const show = n && !this.drag?.moved && !this.wire && !this.editor && !this.marquee && this.mode === "select";
      bar.classList.toggle("hidden", !show);
      if (show) {
        const s = scr(n);
        const halfBar = (bar.offsetWidth || 400) / 2;
        const lo = this.insets.left + halfBar;
        const hi = this.host.clientWidth - 12 - halfBar;
        const cxBar = s.x + s.w / 2;
        const left = hi < lo ? cxBar : Math.min(hi, Math.max(lo, cxBar));
        // Prefer the slot above the node; flip below when that would leave the stage or cover a
        // neighbouring component or a wire caption (and the slot below is clear).
        const barH = Math.max(36, bar.offsetHeight || 0);
        const worldBox = (top) => ({ x1: (left - halfBar - this.pan.x) / this.zoom, x2: (left + halfBar - this.pan.x) / this.zoom, y1: (top - this.pan.y) / this.zoom, y2: (top + barH - this.pan.y) / this.zoom });
        const others = this.graph.nodes.filter((o) => o.id !== n.id);
        // `placedLabels` holds the box of EVERY caption rendered this frame, in world coordinates.
        const covers = (top) => barCovers(growBox(worldBox(top), BAR_CLEARANCE / this.zoom), others, this.placedLabels);
        const above = s.y - barH - 10;
        const below = s.y + s.h + 12;
        barBelow = above < this.insets.top - 6 || (covers(above) && !covers(below));
        // The chosen slot is still busy (e.g. `INSERT job` above AND `Enqueue` below `Job API`):
        // search both slots, sliding the bar sideways if needed, for a spot that covers nothing.
        let barLeft = left;
        if (covers(barBelow ? below : above)) {
          const z = this.zoom;
          const pick = chooseBarPlacement({
            cx: (left - this.pan.x) / z,
            halfW: halfBar / z,
            h: barH / z,
            aboveY: (above - this.pan.y) / z,
            belowY: (below - this.pan.y) / z,
            lo: (lo - this.pan.x) / z,
            hi: (hi - this.pan.x) / z,
            anchor: { x1: n.x, x2: n.x + NODE_W },
            aboveOffStage: above < this.insets.top - 6,
            nodes: others,
            labelRects: this.placedLabels,
            pad: BAR_CLEARANCE / z,
          });
          barBelow = pick.side === "below";
          barLeft = this.pan.x + pick.cx * z;
        }
        bar.style.left = `${barLeft.toFixed(1)}px`;
        bar.style.top = `${(barBelow ? below : above).toFixed(1)}px`;
        const f = this.faultOf(n.id) || {};
        bar.querySelector('[data-node-action="crash"]')?.classList.toggle("is-on", Boolean(f.crashed));
        bar.querySelector('[data-node-action="slow"]')?.classList.toggle("is-on", Number(f.latencyMs) > 0);
      }
    }
    // Callout card under the spotlit node
    const co = this.calloutEl;
    if (co) {
      const n = this.callout ? this.nodeById(this.callout.nodeId) : null;
      co.classList.toggle("hidden", !n);
      if (n) {
        const s = scr(n);
        const sameAsBar = barBelow && this.selected?.id === n.id;
        co.style.top = `${(s.y + s.h + (sameAsBar ? 52 : 12)).toFixed(1)}px`;
        if (co.dataset.key !== `${this.callout.tone}|${this.callout.title}|${this.callout.text}`) {
          co.dataset.key = `${this.callout.tone}|${this.callout.title}|${this.callout.text}`;
          co.dataset.tone = this.callout.tone;
          co.querySelector("[data-callout-title]").textContent = this.callout.title;
          co.querySelector("[data-callout-text]").textContent = this.callout.text;
        }
        // Keep the card fully inside the stage; the arrow keeps pointing at the node.
        const half = co.offsetWidth / 2;
        const cx = s.x + s.w / 2;
        const minX = this.insets.left + half;
        const maxX = this.host.clientWidth - 12 - half;
        const left = maxX < minX ? cx : Math.min(maxX, Math.max(minX, cx));
        co.style.left = `${left.toFixed(1)}px`;
        co.style.setProperty("--arrow-x", `${Math.max(-half + 14, Math.min(half - 14, cx - left)).toFixed(1)}px`);
      }
    }
    // Inline editors
    const ed = this.editor;
    if (ed) {
      const z = this.zoom;
      const px = (v) => `${v.toFixed(1)}px`;
      if (ed.kind === "node") {
        const n = this.nodeById(ed.id);
        if (n) {
          const s = scr(n);
          Object.assign(ed.el.style, { left: px(s.x + 42 * z), top: px(s.y + 8 * z), width: px((NODE_W - 48) * z), height: px(22 * z), fontSize: px(12.5 * z) });
        }
      } else if (ed.kind === "frame") {
        const f = this.annotations.frames.find((x) => x.id === ed.id);
        if (f) Object.assign(ed.el.style, { left: px(this.pan.x + f.x * z), top: px(this.pan.y + (f.y - 24) * z), width: px(Math.max(150, Math.min(f.w, 260)) * z), height: px(21 * z), fontSize: px(11.5 * z) });
      } else if (ed.kind === "text") {
        const t = this.annotations.texts.find((x) => x.id === ed.id);
        if (t) {
          const lines = ed.el.value.split("\n");
          const cols = Math.max(22, ...lines.map((l) => l.length + 2));
          Object.assign(ed.el.style, {
            left: px(this.pan.x + (t.x - 6) * z),
            top: px(this.pan.y + (t.y - 4) * z),
            width: px((cols * TEXT_CHAR_W + 14) * z),
            height: px((lines.length * TEXT_LINE_H + 10) * z),
            fontSize: px(12 * z),
            lineHeight: px(TEXT_LINE_H * z),
          });
        }
      }
    }
  }

  // ---------------------------------------------------------------- render

  liveStatForNode(n) {
    const st = this.liveState?.nodes?.[n.id];
    if (st?.sqlite) {
      const tbls = st.sqlite.tables || [];
      const rows = tbls.reduce((a, t) => a + (t.rowCount || 0), 0);
      return `${tbls.length} tbl · ${rows} row${rows === 1 ? "" : "s"}`;
    }
    if (st?.cache) {
      const s = st.cache.stats || {};
      if (st.cache.streams?.length) return `stream · ${st.cache.streams[0].length} ev`;
      if (st.cache.buckets?.length) return `rem ${st.cache.buckets[0].tokens} · lua ${s.luaCalls || 0}`;
      return `hit ${s.hits || 0} · miss ${s.misses || 0}`;
    }
    if (st?.queue) return `q ${st.queue.depth} · dlq ${st.queue.dlqCount}`;
    if (st?.storage) {
      const b = st.storage.blobs?.length || 0;
      const d = st.storage.stats?.dedupHits || 0;
      return `${b} blob${b === 1 ? "" : "s"}${d ? ` · ${d} dedup` : ""}`;
    }
    if (st?.worker) {
      if (st.worker.indexedDocs) return `${st.worker.indexedDocs} docs`;
      if (st.worker.externalCallCount) return `${st.worker.externalCallCount} ext call${st.worker.externalCallCount === 1 ? "" : "s"}`;
      return `${st.worker.processedCount || 0} ran`;
    }
    const hits = this.hitCounts.get(n.id) || 0;
    return hits ? `${hits} req` : "idle";
  }

  faultPillForNode(n) {
    const f = this.faultOf(n.id);
    if (f?.crashed) return { text: "CRASHED", cls: "is-crash" };
    if (f?.partitioned) return { text: "PARTITION", cls: "is-crash" };
    if (this.replayDown.has(n.id)) return { text: "DOWN IN REPLAY", cls: "is-crash" };
    if (this.failNodeId === n.id) return { text: "FAIL", cls: "is-crash is-fail" };
    if (!f) return null;
    if (f.latencyMs > 0 && f.pausedMs > 0) return { text: `+${f.latencyMs}ms · GC`, cls: "is-warn" };
    if (f.latencyMs > 0) return { text: `+${f.latencyMs}ms`, cls: "is-warn" };
    if (f.pausedMs > 0) return { text: "GC PAUSE", cls: "is-warn" };
    return null;
  }

  isDown(id) {
    const f = this.faultOf(id);
    return Boolean(f?.crashed || f?.partitioned || this.replayDown.has(id));
  }

  edgeMarker({ isAct, isSpot, spotFail, isBroken, isSel }) {
    return spotFail || (isBroken && !isAct) ? "url(#arrow-broken)" : isAct || isSpot ? "url(#arrow-active)" : isSel ? "url(#arrow-selected)" : "url(#arrow-normal)";
  }

  render() {
    const { nodes, edges } = this.graph;
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    this.routedEdges = routeGraphEdges(nodes, edges);
    this.labelPos.clear();
    const nodeRects = nodes.map((n) => {
      const pill = this.faultPillForNode(n);
      return { x1: n.x, y1: n.y - (pill ? 12 : 0), x2: n.x + NODE_W, y2: n.y + NODE_H + 4 };
    });
    this.nodeRects = nodeRects;
    const placed = [];
    const multi = this.sel.length > 1;

    // Zone frames: behind everything, so they read as architectural boundaries.
    const frameHtml = [];
    for (const f of this.annotations.frames) {
      const isSel = this.isSel("frame", f.id);
      const label = trunc(f.label || "Zone", 34);
      const tw = label.length * 6.9 + 14;
      const editing = this.editor?.kind === "frame" && this.editor.id === f.id;
      frameHtml.push(
        `<g class="sd-frame ${f.style === "solid" ? "is-solid" : ""} ${isSel ? "is-selected" : ""}" data-frame-id="${xmlEscape(f.id)}">
          <rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="12" class="sd-frame-box"></rect>
          <rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="12" class="sd-frame-hit"></rect>
          <g class="sd-frame-title" data-frame-title="1" ${editing ? 'style="opacity:0"' : ""}><rect x="${f.x}" y="${f.y - 22}" width="${tw.toFixed(1)}" height="18" rx="5" class="sd-frame-title-bg"></rect><text x="${f.x + 7}" y="${f.y - 9.2}" class="sd-frame-title-txt">${xmlEscape(label)}</text></g>
          ${isSel && !multi ? `<rect x="${f.x + f.w - 7}" y="${f.y + f.h - 7}" width="14" height="14" rx="4" class="sd-frame-handle" data-frame-resize="1"></rect>` : ""}
        </g>`
      );
    }
    this.framesLayer.innerHTML = frameHtml.join("");

    const edgeHtml = [];
    const labelHtml = [];
    for (const e of edges) {
      const pts = this.routedEdges.get(e.id);
      if (!pts) continue;
      const d = edgePathD(pts);
      const isSel = this.isSel("edge", e.id);
      const isAct = (this.activeEdges.get(e.id) || 0) > 0;
      const isBroken = this.isDown(e.from) || this.isDown(e.to);
      const isSpot = this.spot?.edgeId === e.id;
      const spotFail = isSpot && this.spot.tone === "error";
      const marker = this.edgeMarker({ isAct, isSpot, spotFail, isBroken, isSel });
      const cls = ["sd-edge-group", isSel && "is-selected", isAct && "is-active", isBroken && "is-broken", isSpot && "is-spot", spotFail && "spot-fail"].filter(Boolean).join(" ");
      edgeHtml.push(
        `<g class="${cls}" data-edge-id="${xmlEscape(e.id)}"><path d="${d}" class="sd-edge-hit" fill="none"></path><path d="${d}" class="sd-edge-line" fill="none" marker-end="${marker}"></path></g>`
      );
      if (e.label) {
        const pos = placeLabel(pts, trunc(e.label, 22), nodeRects, placed);
        placed.push(pos.rect);
        this.labelPos.set(e.id, pos);
        const w = pos.w;
        labelHtml.push(
          `<g class="${cls} sd-edge-label-g" data-edge-id="${xmlEscape(e.id)}" transform="translate(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)})"><rect x="${(-w / 2).toFixed(1)}" y="${-LABEL_H / 2}" width="${w.toFixed(1)}" height="${LABEL_H}" rx="9" class="sd-edge-label-bg"></rect><text x="0" y="3.6" text-anchor="middle" class="sd-edge-label">${xmlEscape(pos.text)}</text><title>${xmlEscape(e.label)}</title></g>`
        );
      }
    }
    this.placedLabels = placed;
    this.edgesLayer.innerHTML = edgeHtml.join("");
    this.labelsLayer.innerHTML = labelHtml.join("");

    // Nodes
    const wireFrom = this.wire?.fromId || (this.mode === "connect" ? this.connectFromId : null);
    const hint = this.wireHint();
    const wireFromType = wireFrom ? nodeMap.get(wireFrom)?.type : null;
    // Failure spotlight: the hop's other end (the immediate upstream) stays crisp next to the failing node.
    const spotEdge = this.spot?.tone === "error" && this.spot.edgeId ? edges.find((e) => e.id === this.spot.edgeId) : null;
    const spotUpId = spotEdge ? (spotEdge.from === this.spot.nodeId ? spotEdge.to : spotEdge.from) : null;
    const footPath = `M0.8 ${FOOT_Y} H${NODE_W - 0.8} V${NODE_H - 10} a9.2 9.2 0 0 1 -9.2 9.2 H10 a9.2 9.2 0 0 1 -9.2 -9.2 Z`;
    const nodeHtml = [];
    for (const n of nodes) {
      const meta = NODE_TYPE_MAP.get(n.type) || NODE_CATALOG[2];
      const f = this.faultOf(n.id) || {};
      const isSel = this.isSel("node", n.id);
      const pill = this.faultPillForNode(n);
      const isCrashed = this.isDown(n.id);
      const isSlow = !isCrashed && (f.latencyMs > 0 || f.pausedMs > 0);
      const canDrop = wireFrom && wireFrom !== n.id && !edges.some((e) => e.from === wireFrom && e.to === n.id);
      const hovered = canDrop && hint?.targetId === n.id;
      const pulse = this.pulses.get(n.id);
      const isSpot = this.spot?.nodeId === n.id;
      const cls = [
        "sd-node",
        `type-${meta.type}`,
        isSel && "is-selected",
        wireFrom === n.id && "is-connect-src",
        // Green dashed outline only where the wire respects the layering; an anti-pattern target
        // stays neutral until hovered (amber + reason).
        canDrop && describeConnection(wireFromType, n.type).valid && "is-drop-ok",
        hovered && "is-drop-hover",
        hovered && !hint.valid && "is-drop-warn",
        isCrashed && "is-crashed",
        isSlow && "is-slow",
        pulse && `is-pulse tone-${pulse}`,
        isSpot && `is-spot spot-${this.spot.tone}`,
        spotUpId === n.id && "is-spot-up",
        this.failNodeId === n.id && "is-failed",
        this.drag?.moved && isSel && "is-dragging",
        this.editor?.kind === "node" && this.editor.id === n.id && "is-renaming",
      ]
        .filter(Boolean)
        .join(" ");

      const typeW = meta.badge.length * 5.9 + 12;
      const pillW = pill ? pill.text.length * 5.9 + 16 : 0;
      const dotCls = isCrashed ? "is-bad" : isSlow ? "is-warn" : "is-ok";
      nodeHtml.push(`
        <g class="${cls}" data-node-id="${xmlEscape(n.id)}" transform="translate(${n.x}, ${n.y})">
          <g class="sd-node-card">
            <rect x="0" y="3.5" width="${NODE_W}" height="${NODE_H}" rx="11" class="sd-node-base"></rect>
            <rect x="0" y="0" width="${NODE_W}" height="${NODE_H}" rx="10" class="sd-node-box"></rect>
            <path d="${footPath}" class="sd-node-foot"></path>
            <rect x="10" y="10" width="28" height="28" rx="8" class="sd-node-icon-bg"></rect>
            <g class="sd-node-icon" transform="translate(16, 16)" fill="none" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[meta.type] || ""}</g>
            <text x="46" y="22.5" class="sd-node-title">${xmlEscape(trunc(n.label, 18))}</text>
            <text x="46" y="37.5" class="sd-node-note">${xmlEscape(trunc(n.note || meta.defaultNote, 21))}</text>
            <circle cx="14.5" cy="${FOOT_Y + 13}" r="3.2" class="sd-node-dot ${dotCls}"></circle>
            <text x="23.5" y="${FOOT_Y + 16.6}" class="sd-node-stat">${xmlEscape(trunc(this.liveStatForNode(n), 17))}</text>
            <rect x="${NODE_W - typeW - 8}" y="${FOOT_Y + 5.5}" width="${typeW}" height="15" rx="7.5" class="sd-node-type-bg"></rect>
            <text x="${NODE_W - 8 - typeW / 2}" y="${FOOT_Y + 16.2}" text-anchor="middle" class="sd-node-type-txt">${xmlEscape(meta.badge)}</text>
            ${isCrashed ? `<rect x="0" y="0" width="${NODE_W}" height="${NODE_H}" rx="10" class="sd-node-hatch" fill="url(#hatch-crash)"></rect>` : ""}
            <rect x="0" y="0" width="${NODE_W}" height="${NODE_H}" rx="10" class="sd-node-rim"></rect>
          </g>
          ${
            pill
              ? `<g class="sd-node-fault ${pill.cls}" transform="translate(${NODE_W - pillW - 6}, -9)"><rect x="0" y="0" width="${pillW}" height="17" rx="8.5"></rect><text x="${pillW / 2}" y="12" text-anchor="middle">${xmlEscape(pill.text)}</text></g>`
              : ""
          }
          <g class="sd-port" data-port="n" transform="translate(${NODE_W / 2}, 0)"><circle r="10" class="sd-port-hit"></circle><circle r="4.4" class="sd-port-dot"></circle></g>
          <g class="sd-port" data-port="e" transform="translate(${NODE_W}, ${NODE_H / 2})"><circle r="10" class="sd-port-hit"></circle><circle r="4.4" class="sd-port-dot"></circle></g>
          <g class="sd-port" data-port="s" transform="translate(${NODE_W / 2}, ${NODE_H})"><circle r="10" class="sd-port-hit"></circle><circle r="4.4" class="sd-port-dot"></circle></g>
          <g class="sd-port" data-port="w" transform="translate(0, ${NODE_H / 2})"><circle r="10" class="sd-port-hit"></circle><circle r="4.4" class="sd-port-dot"></circle></g>
        </g>
      `);
    }
    this.nodesLayer.innerHTML = nodeHtml.join("");

    // Ink + text notes: above the cards, like marker on a whiteboard.
    const annotHtml = [];
    for (const s of this.annotations.strokes) {
      const d = strokePathD(s.points);
      annotHtml.push(`<g class="sd-stroke ${this.isSel("stroke", s.id) ? "is-selected" : ""}" data-stroke-id="${xmlEscape(s.id)}" style="--pen:${inkColor(s.color)}"><path d="${d}" class="sd-stroke-hit" fill="none"></path><path d="${d}" class="sd-stroke-line" fill="none"></path></g>`);
    }
    for (const t of this.annotations.texts) {
      if (this.editor?.kind === "text" && this.editor.id === t.id) continue;
      const b = textBox(t);
      const lines = String(t.text).split("\n");
      annotHtml.push(
        `<g class="sd-text ${this.isSel("text", t.id) ? "is-selected" : ""}" data-text-id="${xmlEscape(t.id)}" transform="translate(${t.x}, ${t.y})"><rect x="-5" y="-3" width="${b.w.toFixed(1)}" height="${b.h}" rx="5" class="sd-text-hit"></rect><text class="sd-text-txt" xml:space="preserve">${lines
          .map((l, i) => `<tspan x="0" y="${13 + i * TEXT_LINE_H}">${xmlEscape(l) || " "}</tspan>`)
          .join("")}</text></g>`
      );
    }
    this.annotLayer.innerHTML = annotHtml.join("");

    this.svg.classList.toggle("has-fail-spot", this.spot?.tone === "error");
    this.host?.classList.toggle("is-empty", nodes.length === 0); // shows the "Empty whiteboard" watermark
    this.svg.classList.toggle("is-wiring", Boolean(this.wire));

    // Overlay: rubber-band wire, marquee, group outline, frame being drawn
    const over = [];
    if (this.wire) {
      const src = nodeMap.get(this.wire.fromId);
      const tgt = this.wire.hoverId ? nodeMap.get(this.wire.hoverId) : null;
      if (src) {
        const pts = tgt && tgt.id !== src.id ? routeEdge(src, tgt) : null;
        const d = pts ? edgePathD(pts) : `M ${this.wire.sx} ${this.wire.sy} L ${this.wire.x.toFixed(1)} ${this.wire.y.toFixed(1)}`;
        const warn = pts && hint && !hint.valid;
        over.push(`<path d="${d}" class="sd-rubber ${pts ? (warn ? "is-warn" : "is-valid") : ""}" fill="none" marker-end="url(#arrow-${pts && !warn ? "ok" : "selected"})"></path>`);
      }
    }
    // "What snaps to what": a role pill on the hovered target — green when the layering is sound,
    // amber + dashed (with the one-line reason under the card) for an architectural anti-pattern.
    const tgtNode = hint ? nodeMap.get(hint.targetId) : null;
    if (tgtNode && !edges.some((e) => e.from === wireFrom && e.to === tgtNode.id)) {
      const pillW = hint.roleHint.length * 6.3 + 20;
      const cx = tgtNode.x + NODE_W / 2;
      over.push(
        `<g class="sd-snap-hint ${hint.valid ? "is-valid" : "is-warn"}" transform="translate(${cx}, ${tgtNode.y - 22})"><rect x="${(-pillW / 2).toFixed(1)}" y="-11" width="${pillW.toFixed(1)}" height="22" rx="11"></rect><text x="0" y="3.8" text-anchor="middle">${xmlEscape(hint.roleHint)}</text></g>`
      );
      if (!hint.valid && hint.reason) {
        const rw = hint.reason.length * 5.75 + 20;
        over.push(
          `<g class="sd-snap-reason" transform="translate(${cx}, ${tgtNode.y + NODE_H + 20})"><rect x="${(-rw / 2).toFixed(1)}" y="-10.5" width="${rw.toFixed(1)}" height="21" rx="6"></rect><text x="0" y="3.6" text-anchor="middle">${xmlEscape(hint.reason)}</text></g>`
        );
      }
    }
    if (multi && !this.marquee) {
      const boxes = this.sel.map((s) => this.boxOf(s)).filter(Boolean);
      if (boxes.length > 1) {
        const x1 = Math.min(...boxes.map((b) => b.x1)) - 8;
        const y1 = Math.min(...boxes.map((b) => b.y1)) - 8;
        const x2 = Math.max(...boxes.map((b) => b.x2)) + 8;
        const y2 = Math.max(...boxes.map((b) => b.y2)) + 10;
        over.push(`<rect x="${x1}" y="${y1}" width="${x2 - x1}" height="${y2 - y1}" rx="8" class="sd-group-box"></rect>`);
      }
    }
    const rectOf = (r, cls) => `<rect x="${Math.min(r.x0, r.x1).toFixed(1)}" y="${Math.min(r.y0, r.y1).toFixed(1)}" width="${Math.abs(r.x1 - r.x0).toFixed(1)}" height="${Math.abs(r.y1 - r.y0).toFixed(1)}" rx="${cls === "sd-marquee" ? 2 : 12}" class="${cls}"></rect>`;
    if (this.marquee?.moved) over.push(rectOf(this.marquee, "sd-marquee"));
    if (this.draw?.kind === "frame") over.push(rectOf(this.draw, "sd-frame-draft"));
    if (this.draw?.kind === "pen") over.push(`<path d="${strokePathD(this.draw.points)}" class="sd-stroke-line is-draft" fill="none" style="--pen:${inkColor(this.penColor)}"></path>`);
    this.overlayLayer.innerHTML = over.join("");

    this.applyTransform();
  }

  // ---------------------------------------------------------------- packet animation

  clearFx() {
    this.animToken++;
    this.activeEdges.clear();
    this.pulses.clear();
    this.badgeStacks.clear();
    this.packetsLayer.innerHTML = "";
    this.fxLayer.innerHTML = "";
  }

  /** Forget the isolated-run fault styling painted by a challenge replay. */
  clearReplay() {
    if (!this.replayDown.size) return;
    this.replayDown.clear();
    this.render();
  }

  /** Keep a quiet red rim + FAIL pill on the component that broke the last challenge run. */
  setFailMark(nodeId) {
    const next = nodeId && this.nodeById(nodeId) ? nodeId : null;
    if (next === this.failNodeId) return;
    this.failNodeId = next;
    this.render();
  }

  clearFailMark() {
    this.setFailMark(null);
  }

  /** A passing live trace through the marked component retires its stale FAIL pill. Returns true if cleared. */
  clearFailMarkIfPassed(traces) {
    if (!shouldClearFailMark(this.failNodeId, traces)) return false;
    this.clearFailMark();
    return true;
  }

  resetHitCounts() {
    this.hitCounts.clear();
  }

  /**
   * Count accepted LIVE traffic the moment it arrives. Counting is never tied to the comet
   * animation: a rapid second Send or a hop click cancels the frames, not the requests.
   */
  recordLiveHits(traces) {
    const delta = liveHitDelta(traces, (id) => Boolean(this.nodeById(id)));
    for (const [id, n] of delta) {
      this.hitCounts.set(id, (this.hitCounts.get(id) || 0) + n);
      this.refreshNodeStat(id);
    }
    return delta;
  }

  /** Toggle the flowing style on one wire without tearing down the SVG (keeps selection + spotlight). */
  setEdgeActive(edgeId, delta) {
    const next = Math.max(0, (this.activeEdges.get(edgeId) || 0) + delta);
    if (next) this.activeEdges.set(edgeId, next);
    else this.activeEdges.delete(edgeId);
    const isAct = next > 0;
    for (const layer of [this.edgesLayer, this.labelsLayer]) {
      layer.querySelectorAll(`[data-edge-id="${CSS.escape(edgeId)}"]`).forEach((el) => {
        el.classList.toggle("is-active", isAct);
        const marker = this.edgeMarker({
          isAct,
          isSpot: el.classList.contains("is-spot"),
          spotFail: el.classList.contains("spot-fail"),
          isBroken: el.classList.contains("is-broken"),
          isSel: el.classList.contains("is-selected"),
        });
        el.querySelector(".sd-edge-line")?.setAttribute("marker-end", marker);
      });
    }
  }

  /** Keycap press + ring pulse when a packet lands. */
  pulseNode(nodeId, tone) {
    this.pulses.set(nodeId, tone);
    const el = this.nodesLayer.querySelector(`[data-node-id="${CSS.escape(nodeId)}"]`);
    if (el) {
      el.classList.remove("is-pulse", "tone-ok", "tone-warn", "tone-error", "tone-cached");
      void el.getBoundingClientRect();
      el.classList.add("is-pulse", `tone-${tone}`);
    }
    const token = this.animToken;
    setTimeout(() => {
      if (token !== this.animToken || this.pulses.get(nodeId) !== tone) return;
      this.pulses.delete(nodeId);
      this.nodesLayer.querySelector(`[data-node-id="${CSS.escape(nodeId)}"]`)?.classList.remove("is-pulse", `tone-${tone}`);
    }, 520);
  }

  /** Floating micro-badge (`+1 row`, `HIT`, `429`, `DLQ`, `FENCED`) rising above a node. */
  spawnBadge(nodeId, text, tone) {
    const n = this.nodeById(nodeId);
    if (!n) return;
    const w = text.length * 6.3 + 16;
    const g = document.createElementNS(SVG_NS, "g");
    const body = `<g class="fx-badge-in"><rect x="${-w / 2}" y="-10" width="${w}" height="20" rx="10"></rect><text x="0" y="4" text-anchor="middle">${xmlEscape(text)}</text></g>`;
    if (text.startsWith("Replay:")) {
      // A replay narrates one step at a time: the previous step's badge leaves when the next lands.
      this.fxLayer.querySelectorAll(".fx-badge.is-replay").forEach((el) => el.remove());
      g.setAttribute("class", `fx-badge is-replay tone-${tone}`);
      g.setAttribute("transform", `translate(${n.x + NODE_W * 0.36}, ${n.y - 16})`);
      g.innerHTML = body;
      this.fxLayer.appendChild(g);
      setTimeout(() => g.remove(), 1500);
      return;
    }
    const stack = this.badgeStacks.get(nodeId) || 0;
    this.badgeStacks.set(nodeId, stack + 1);
    g.setAttribute("class", `fx-badge tone-${tone}`);
    g.setAttribute("transform", `translate(${n.x + NODE_W * 0.36}, ${n.y - 16 - (stack % 4) * 21})`);
    g.innerHTML = body;
    this.fxLayer.appendChild(g);
    setTimeout(() => {
      g.remove();
      this.badgeStacks.set(nodeId, Math.max(0, (this.badgeStacks.get(nodeId) || 1) - 1));
    }, 1500);
  }

  /** Update one node's footer stat in place (no SVG teardown). */
  refreshNodeStat(nodeId) {
    const n = this.nodeById(nodeId);
    const el = n && this.nodesLayer.querySelector(`[data-node-id="${CSS.escape(nodeId)}"] .sd-node-stat`);
    if (el) el.textContent = trunc(this.liveStatForNode(n), 17);
  }

  /**
   * Fly one comet along a trace.
   *  - `live`:   real workspace traffic (its request counters were already added by recordLiveHits).
   *  - `replay`: an isolated evaluator trace — badges are labelled `Replay: …` and nodes the run
   *              crashed are painted as down so the dot never contradicts the CRASH badge.
   */
  async runPacket(trace, { token, delay = 0, labelled = true, speed = 1, live = false, replay = false }) {
    if (delay) await sleep(delay);
    if (token !== this.animToken) return;
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "packet");
    const TRAIL = 6;
    g.innerHTML = Array.from({ length: TRAIL }, (_, i) => `<circle r="${(5.4 - i * 0.7).toFixed(1)}" class="packet-trail" style="opacity:${(0.42 - i * 0.065).toFixed(2)}"></circle>`).reverse().join("") + `<circle r="6.2" class="packet-head"></circle><circle r="2.3" class="packet-core"></circle>`;
    g.style.display = "none";
    this.packetsLayer.appendChild(g);
    const trail = [...g.querySelectorAll(".packet-trail")].reverse();
    const head = g.querySelector(".packet-head");
    const core = g.querySelector(".packet-core");
    const edgeMap = new Map(this.graph.edges.map((e) => [e.id, e]));

    // Action pill: lives in #fx-layer and rides with the comet, so a hop never rebuilds the SVG.
    let pill = null;
    if (labelled) {
      pill = document.createElementNS(SVG_NS, "g");
      pill.innerHTML = `<rect y="-10" height="20" rx="6"></rect><text x="0" y="3.8" text-anchor="middle"></text>`;
      pill.style.display = "none";
      this.fxLayer.appendChild(pill);
    }
    let pillLift = ACTION_PILL_LIFT;
    const showPill = (hop, edge, tone, pts) => {
      if (!pill) return false;
      const text = trunc(hop.action, 24);
      const a = normWords(text);
      const l = normWords(edge?.label);
      // The wire's own caption already says it ("Enqueue" vs ENQUEUE): never stack a duplicate.
      if (!a || (l && (l.includes(a) || a.includes(l)))) {
        pill.style.display = "none";
        return false;
      }
      const w = labelWidth(text) + 4;
      pill.setAttribute("class", `sd-action-pill tone-${tone}`);
      const rect = pill.firstElementChild;
      rect.setAttribute("x", (-w / 2).toFixed(1));
      rect.setAttribute("width", w.toFixed(1));
      pill.lastElementChild.textContent = text;
      pill.style.display = "";
      pillLift = actionPillLift(pts, w, this.placedLabels);
      return true;
    };

    for (const hop of trace.hops) {
      if (token !== this.animToken) break;
      const tone = toneOf(hop.status);
      let pts = hop.edgeId ? this.routedEdges.get(hop.edgeId) : null;
      const edge = hop.edgeId ? edgeMap.get(hop.edgeId) : null;
      if (pts && edge && hop.fromId && hop.fromId === edge.to && hop.toId === edge.from) pts = [...pts].reverse();

      if (pts && pts.length >= 2) {
        g.setAttribute("class", `packet tone-${tone}`);
        g.style.display = "";
        this.setEdgeActive(hop.edgeId, +1);
        const pillOn = showPill(hop, edge, tone, pts);
        // Duration scales with hop latency: a slowed node visibly crawls.
        const dur = Math.min(1900, 300 + Number(hop.latencyMs || 0) * 2.4) / speed;
        const start = performance.now();
        await new Promise((resolve) => {
          const step = (now) => {
            if (token !== this.animToken) return resolve();
            const t = Math.min(1, (now - start) / dur);
            if (!this.routedEdges.get(hop.edgeId)) return resolve();
            const p = samplePolyline(pts, t);
            head.setAttribute("cx", p.x.toFixed(1));
            head.setAttribute("cy", p.y.toFixed(1));
            core.setAttribute("cx", p.x.toFixed(1));
            core.setAttribute("cy", p.y.toFixed(1));
            trail.forEach((c, i) => {
              const q = samplePolyline(pts, Math.max(0, t - (i + 1) * 0.05));
              c.setAttribute("cx", q.x.toFixed(1));
              c.setAttribute("cy", q.y.toFixed(1));
            });
            if (pillOn) pill.setAttribute("transform", `translate(${p.x.toFixed(1)}, ${(p.y - pillLift).toFixed(1)})`);
            if (t < 1) requestAnimationFrame(step);
            else resolve();
          };
          requestAnimationFrame(step);
        });
        if (token !== this.animToken) break;
        this.setEdgeActive(hop.edgeId, -1);
      } else if (pill) {
        pill.style.display = "none";
      }

      if (hop.toId && this.nodeById(hop.toId)) {
        if (replay && hopShowsTargetDown(hop) && !this.isDown(hop.toId)) {
          this.replayDown.add(hop.toId);
          this.render(); // rare: only when the isolated run crashed a node that is healthy live
        }
        this.pulseNode(hop.toId, tone);
        const badge = microBadgeForHop(hop, { replay });
        if (badge) this.spawnBadge(hop.toId, badge.text, badge.tone);
        this.onPacketLand?.(tone, { live, replay });
        await sleep(pts ? 120 : 200);
      }
    }
    g.remove();
    pill?.remove();
  }

  /**
   * Animate one or many traces concurrently. Many traces (Burst) are staggered so all packets
   * are visibly in flight at once.
   */
  async playTraces(traces, { stagger = 150, live = false, replay = false } = {}) {
    const list = (traces || []).filter((t) => t && Array.isArray(t.hops) && t.hops.length);
    if (!list.length) return;
    this.clearFx();
    this.replayDown.clear();
    const token = this.animToken;
    this.render();
    const many = list.length > 1;
    await Promise.all(list.map((t, i) => this.runPacket(t, { token, delay: many ? i * stagger : 0, labelled: !many, speed: many ? 0.85 : 1, live, replay })));
    if (token !== this.animToken) return;
    await sleep(420);
    if (token !== this.animToken) return;
    this.activeEdges.clear();
    this.render();
  }

  animateTrace(trace, opts = {}) {
    return this.playTraces([trace], opts);
  }

  // ---------------------------------------------------------------- pointer + wheel events

  /**
   * Abort the gesture in progress and roll it back: no wire, frame, ink stroke, move or resize is
   * committed, and the rubber band / marquee disappears. `pointerId` null cancels whatever is active.
   * Returns the kind of gesture that was cancelled (or null).
   */
  cancelGesture(pointerId = null) {
    const mine = (g) => g && (pointerId == null || g.pointerId === pointerId);
    let kind = null;
    if (mine(this.panDrag)) {
      this.panDrag = null;
      this.svg.classList.remove("is-panning");
      kind = "pan";
    }
    if (mine(this.draw)) {
      kind = this.draw.kind;
      this.draw = null; // the half-drawn frame / stroke is discarded; the tool stays armed
    }
    if (mine(this.resize)) {
      const f = this.annotations.frames.find((x) => x.id === this.resize.id);
      if (f && Number.isFinite(this.resize.ow) && Number.isFinite(this.resize.oh)) {
        f.w = this.resize.ow;
        f.h = this.resize.oh;
      }
      this.resize = null;
      kind = "resize";
    }
    if (mine(this.wire)) {
      this.wire = null; // no edge, no tool change: the wire simply never happened
      kind = "wire";
    }
    if (mine(this.drag)) {
      const d = this.drag;
      this.drag = null;
      if (d.moved && d.origins) this.applyDelta(d.origins, 0, 0);
      if (d.preClone) {
        this.graph.nodes = d.preClone.nodes;
        this.graph.edges = d.preClone.edges;
        this.annotations.frames = d.preClone.frames;
        this.annotations.texts = d.preClone.texts;
        this.annotations.strokes = d.preClone.strokes;
        this.sel = d.preClone.sel.filter((x) => this.itemOf(x));
      }
      kind = "drag";
    }
    if (mine(this.marquee)) {
      const m = this.marquee;
      this.marquee = null;
      this.sel = m.base.filter((x) => this.itemOf(x)); // the app never heard about the in-progress catch
      kind = "marquee";
    }
    if (kind) this.render();
    return kind;
  }

  startPan(ev) {
    this.panDrag = { pointerId: ev.pointerId, startX: ev.clientX, startY: ev.clientY, origX: this.pan.x, origY: this.pan.y };
    this.panToken = (this.panToken || 0) + 1;
    this.svg.setPointerCapture(ev.pointerId);
    this.svg.classList.add("is-panning");
  }

  /** Everything a marquee rectangle catches: cards/notes/ink it touches, frames it fully encloses. */
  itemsInRect(r) {
    const box = { x1: Math.min(r.x0, r.x1), y1: Math.min(r.y0, r.y1), x2: Math.max(r.x0, r.x1), y2: Math.max(r.y0, r.y1) };
    const out = [];
    for (const n of this.graph.nodes) if (rectsHit(box, nodeRect(n))) out.push({ kind: "node", id: n.id });
    for (const f of this.annotations.frames) if (f.x >= box.x1 && f.y >= box.y1 && f.x + f.w <= box.x2 && f.y + f.h <= box.y2) out.push({ kind: "frame", id: f.id });
    for (const t of this.annotations.texts) if (rectsHit(box, textBox(t))) out.push({ kind: "text", id: t.id });
    for (const s of this.annotations.strokes) if (rectsHit(box, strokeBox(s))) out.push({ kind: "stroke", id: s.id });
    return out;
  }

  bindEvents() {
    const typingTarget = () => {
      const el = document.activeElement;
      return el && (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable);
    };
    // Hold Space to pan (Excalidraw). Released on keyup / window blur.
    const setSpace = (on) => {
      this.spaceHeld = on;
      this.svg.classList.toggle("space-pan", on);
    };
    // Works wherever focus is, as long as the learner is not typing: a focused topbar / drawer
    // button must not block Space + drag. Such a button still gets its normal Space "click"
    // unless the hold was actually used to pan.
    // A focused button / control inside the stage (tool pill, zoom cluster, Send / Burst dock) is
    // still a control: Space activates it. Only focus on the SVG canvas itself (or nothing) makes
    // Space a bare pan modifier.
    const focusInfo = () => {
      const el = document.activeElement;
      const inSvg = Boolean(el) && (el === this.svg || this.svg.contains?.(el));
      const onControl = Boolean(el) && !inSvg && Boolean(el.closest?.("button, a[href], summary, [role='button'], [role='tab'], [role='menuitem'], [role='switch'], [role='checkbox']"));
      const onStage = !el || el === document.body || inSvg || this.host.contains(el);
      return { el, onControl, onStage };
    };
    window.addEventListener("keydown", (ev) => {
      if (ev.code !== "Space" || typingTarget() || document.querySelector(".modal-scrim:not(.hidden)")) return;
      const { onControl, onStage } = focusInfo();
      if (spaceKeyPolicy({ onControl, onStage, panned: this.panned && this.spaceHeld }).suppressKeydown) ev.preventDefault(); // no page scroll
      if (!ev.repeat) {
        this.panned = false;
        setSpace(true);
      }
    });
    window.addEventListener("keyup", (ev) => {
      if (ev.code !== "Space") return;
      const { el, onControl, onStage } = focusInfo();
      const policy = spaceKeyPolicy({ onControl, onStage, panned: this.panned });
      if (this.spaceHeld && policy.suppressKeyup) ev.preventDefault();
      if (policy.blurAfterPan) el?.blur?.(); // the hold was a pan, not a button press
      this.panned = false;
      setSpace(false);
    });
    window.addEventListener("blur", () => setSpace(false));

    this.svg.addEventListener("pointerdown", (ev) => {
      // Pan: middle mouse, Space + drag, or the Hand tool.
      if (ev.button === 1 || (ev.button === 0 && (this.spaceHeld || this.mode === "hand"))) {
        ev.preventDefault();
        this.editor?.el.blur();
        if (this.spaceHeld) this.panned = true;
        this.startPan(ev);
        return;
      }
      if (ev.button !== 0) return;
      const portEl = ev.target.closest("[data-port]");
      const nodeEl = ev.target.closest("[data-node-id]");
      const edgeEl = ev.target.closest("[data-edge-id]");
      const frameEl = ev.target.closest("[data-frame-id]");
      const textEl = ev.target.closest("[data-text-id]");
      const strokeEl = ev.target.closest("[data-stroke-id]");
      this.editor?.el.blur();
      const pt = this.clientToWorld(ev.clientX, ev.clientY);
      const now = performance.now();

      // ---- drawing tools take the whole stage
      if (this.mode === "pen") {
        this.draw = { kind: "pen", pointerId: ev.pointerId, points: [[pt.x, pt.y]] };
        this.svg.setPointerCapture(ev.pointerId);
        ev.preventDefault();
        return;
      }
      if (this.mode === "frame") {
        this.draw = { kind: "frame", pointerId: ev.pointerId, x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y };
        this.svg.setPointerCapture(ev.pointerId);
        ev.preventDefault();
        return;
      }
      if (this.mode === "text") {
        ev.preventDefault();
        const note = this.addText(pt);
        this.setMode("select");
        setTimeout(() => this.editText(note.id, true), 0);
        return;
      }

      // ---- wiring
      if (portEl && nodeEl && this.mode === "select") {
        const nid = nodeEl.getAttribute("data-node-id");
        const n = this.nodeById(nid);
        const port = portEl.getAttribute("data-port");
        const anchor = { n: [NODE_W / 2, 0], e: [NODE_W, NODE_H / 2], s: [NODE_W / 2, NODE_H], w: [0, NODE_H / 2] }[port];
        this.wire = { fromId: nid, pointerId: ev.pointerId, sx: n.x + anchor[0], sy: n.y + anchor[1], x: pt.x, y: pt.y, hoverId: null, startX: ev.clientX, startY: ev.clientY, moved: false, fallback: "connect" };
        this.svg.setPointerCapture(ev.pointerId);
        this.render();
        ev.preventDefault();
        return;
      }
      if (this.mode === "connect") {
        if (!nodeEl) return;
        const nid = nodeEl.getAttribute("data-node-id");
        if (this.connectFromId && this.connectFromId !== nid) {
          const from = this.connectFromId;
          this.setMode("select", null);
          this.addEdge(from, nid);
          return;
        }
        // Arrow tool: press on the source and drag to the target, or click source then target.
        const n = this.nodeById(nid);
        this.wire = { fromId: nid, pointerId: ev.pointerId, sx: n.x + NODE_W / 2, sy: n.y + NODE_H / 2, x: pt.x, y: pt.y, hoverId: null, startX: ev.clientX, startY: ev.clientY, moved: false, fallback: this.connectFromId === nid ? "unset" : "set" };
        this.svg.setPointerCapture(ev.pointerId);
        ev.preventDefault();
        return;
      }

      // ---- select tool
      if (frameEl && ev.target.closest("[data-frame-resize]")) {
        const id = frameEl.getAttribute("data-frame-id");
        const fr = this.annotations.frames.find((x) => x.id === id);
        this.resize = { id, pointerId: ev.pointerId, moved: false, ow: fr?.w, oh: fr?.h };
        this.svg.setPointerCapture(ev.pointerId);
        ev.preventDefault();
        return;
      }

      const hit = nodeEl
        ? { kind: "node", id: nodeEl.getAttribute("data-node-id") }
        : textEl
        ? { kind: "text", id: textEl.getAttribute("data-text-id") }
        : strokeEl
        ? { kind: "stroke", id: strokeEl.getAttribute("data-stroke-id") }
        : edgeEl
        ? { kind: "edge", id: edgeEl.getAttribute("data-edge-id") }
        : frameEl
        ? { kind: "frame", id: frameEl.getAttribute("data-frame-id") }
        : null;

      if (hit && this.itemOf(hit)) {
        // Double-click is detected here because re-rendering on pointerdown replaces the pressed
        // element, which suppresses the browser's native click/dblclick events.
        const isDouble = this.lastDown && this.lastDown.kind === hit.kind && this.lastDown.id === hit.id && now - this.lastDown.at < 380;
        this.lastDown = { ...hit, at: now };
        this.lastBgDown = null;
        const already = this.isSel(hit.kind, hit.id);
        if (ev.shiftKey) {
          // Shift+click toggles membership of the multi-selection.
          this.setSelection(already ? this.sel.filter((s) => !(s.kind === hit.kind && s.id === hit.id)) : [...this.sel, hit]);
          if (already) return;
        } else if (!already) {
          this.setSelection([hit]);
        }
        if (isDouble && !ev.shiftKey) {
          this.lastDown = null;
          ev.preventDefault();
          this.setSelection([hit]);
          if (hit.kind === "node") {
            this.onActivate?.(hit);
            setTimeout(() => this.startRename(hit.id), 0);
          } else if (hit.kind === "frame") setTimeout(() => this.startFrameRename(hit.id), 0);
          else if (hit.kind === "text") setTimeout(() => this.editText(hit.id), 0);
          else this.onActivate?.(hit);
          return;
        }
        if (hit.kind === "edge") return;
        this.drag = {
          pointerId: ev.pointerId,
          startX: ev.clientX,
          startY: ev.clientY,
          startWorld: pt,
          moved: false,
          hit,
          wasSelected: already,
          clone: ev.altKey, // Alt + drag: duplicate and drag the copy
          origins: null,
        };
        this.svg.setPointerCapture(ev.pointerId);
        return;
      }

      // ---- empty canvas: double-click drops a text note, drag draws a marquee
      this.lastDown = null;
      const bg = this.lastBgDown;
      if (bg && now - bg.at < 380 && Math.hypot(ev.clientX - bg.x, ev.clientY - bg.y) < 6) {
        this.lastBgDown = null;
        ev.preventDefault();
        const note = this.addText(pt);
        setTimeout(() => this.editText(note.id, true), 0);
        return;
      }
      this.lastBgDown = { at: now, x: ev.clientX, y: ev.clientY };
      this.clearSpotlight();
      const base = ev.shiftKey ? [...this.sel] : [];
      if (!ev.shiftKey) this.setSelection([]);
      this.marquee = { pointerId: ev.pointerId, x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y, startX: ev.clientX, startY: ev.clientY, moved: false, base };
      this.svg.setPointerCapture(ev.pointerId);
    });

    this.svg.addEventListener("pointermove", (ev) => {
      if (this.panDrag && this.panDrag.pointerId === ev.pointerId) {
        this.pan.x = this.panDrag.origX + (ev.clientX - this.panDrag.startX);
        this.pan.y = this.panDrag.origY + (ev.clientY - this.panDrag.startY);
        this.applyTransform();
        return;
      }
      const pt = this.clientToWorld(ev.clientX, ev.clientY);
      if (this.draw && this.draw.pointerId === ev.pointerId) {
        if (this.draw.kind === "pen") {
          const last = this.draw.points[this.draw.points.length - 1];
          if (Math.hypot(pt.x - last[0], pt.y - last[1]) * this.zoom < 2.5) return;
          this.draw.points.push([Math.round(pt.x * 10) / 10, Math.round(pt.y * 10) / 10]);
          // Live ink without a full re-render.
          let path = this.overlayLayer.querySelector(".sd-stroke-line.is-draft");
          if (!path) {
            path = document.createElementNS(SVG_NS, "path");
            path.setAttribute("class", "sd-stroke-line is-draft");
            path.setAttribute("fill", "none");
            path.style.setProperty("--pen", inkColor(this.penColor));
            this.overlayLayer.appendChild(path);
          }
          path.setAttribute("d", strokePathD(this.draw.points));
        } else {
          this.draw.x1 = pt.x;
          this.draw.y1 = pt.y;
          this.render();
        }
        return;
      }
      if (this.resize && this.resize.pointerId === ev.pointerId) {
        const f = this.annotations.frames.find((x) => x.id === this.resize.id);
        if (!f) return;
        f.w = Math.max(72, snap(pt.x - f.x));
        f.h = Math.max(48, snap(pt.y - f.y));
        this.resize.moved = true;
        this.render();
        return;
      }
      if (this.wire && this.wire.pointerId === ev.pointerId) {
        if (Math.hypot(ev.clientX - this.wire.startX, ev.clientY - this.wire.startY) > 4) this.wire.moved = true;
        if (!this.wire.moved) return;
        const over = this.nodeAt(pt, 8);
        const valid = over && over.id !== this.wire.fromId && !this.graph.edges.some((e) => e.from === this.wire.fromId && e.to === over.id);
        this.wire.x = pt.x;
        this.wire.y = pt.y;
        this.wire.hoverId = valid ? over.id : null;
        this.render();
        return;
      }
      if (this.drag && this.drag.pointerId === ev.pointerId) {
        const d = this.drag;
        if (!d.moved && Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) < 3) return;
        if (!d.moved) {
          if (d.clone) {
            // Shallow pre-clone snapshot: an interrupted gesture removes the copies again.
            const a = this.annotations;
            d.preClone = { nodes: [...this.graph.nodes], edges: [...this.graph.edges], frames: [...a.frames], texts: [...a.texts], strokes: [...a.strokes], sel: [...this.sel] };
            const clones = this.cloneItems(this.moveSet(), 0, 0);
            this.setSelection(clones);
            d.cloned = true;
          }
          d.origins = this.originsOf(this.moveSet());
          d.moved = true;
        }
        this.applyDelta(d.origins, snap(pt.x - d.startWorld.x), snap(pt.y - d.startWorld.y));
        this.render();
        return;
      }
      if (this.marquee && this.marquee.pointerId === ev.pointerId) {
        const m = this.marquee;
        if (!m.moved && Math.hypot(ev.clientX - m.startX, ev.clientY - m.startY) < 4) return;
        m.moved = true;
        m.x1 = pt.x;
        m.y1 = pt.y;
        const caught = this.itemsInRect(m);
        const seen = new Set(m.base.map((s) => `${s.kind}:${s.id}`));
        this.setSelection([...m.base, ...caught.filter((s) => !seen.has(`${s.kind}:${s.id}`))], { silent: true });
        return;
      }
      // Arrow tool, click-click wiring: hovering a candidate target previews what the wire would mean.
      if (this.mode === "connect" && this.connectFromId) {
        const over = this.nodeAt(pt, 4);
        const next = over && over.id !== this.connectFromId ? over.id : null;
        if (next !== this.hoverTargetId) {
          this.hoverTargetId = next;
          this.render();
        }
      }
    });

    const endDrag = (ev) => {
      if (this.panDrag && this.panDrag.pointerId === ev.pointerId) {
        this.panDrag = null;
        this.svg.classList.remove("is-panning");
        return;
      }
      if (this.draw && this.draw.pointerId === ev.pointerId) {
        const d = this.draw;
        this.draw = null;
        if (d.kind === "pen") {
          if (d.points.length >= 3) {
            const stroke = { id: newId("ink"), points: d.points, color: this.penColor };
            this.annotations.strokes.push(stroke);
            this.changed("annotate");
          }
          this.render(); // the pen stays armed, like Excalidraw
        } else {
          const w = Math.abs(d.x1 - d.x0);
          const h = Math.abs(d.y1 - d.y0);
          this.setMode("select");
          if (w >= 36 && h >= 36) {
            const f = this.addFrame({ x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w, h });
            setTimeout(() => this.startFrameRename(f.id), 0);
          }
        }
        return;
      }
      if (this.resize && this.resize.pointerId === ev.pointerId) {
        const moved = this.resize.moved;
        this.resize = null;
        if (moved) this.changed("annotate");
        return;
      }
      if (this.wire && this.wire.pointerId === ev.pointerId) {
        const { fromId, hoverId, moved, fallback } = this.wire;
        this.wire = null;
        if (hoverId) {
          if (this.mode === "connect") this.setMode("select", null);
          this.addEdge(fromId, hoverId);
        } else if (!moved && fallback !== "unset") this.setMode("connect", fromId); // plain click: click-click wiring
        else if (!moved) this.setMode("connect", null);
        else this.render();
        return;
      }
      if (this.drag && this.drag.pointerId === ev.pointerId) {
        const d = this.drag;
        this.drag = null;
        if (d.moved) {
          // Moving / cloning only frames, notes or ink never touches the executable graph.
          this.changed(!touchesRuntime(d.origins) ? "annotate" : d.cloned ? "duplicate" : "move");
          this.render();
        } else if (d.wasSelected && !ev.shiftKey && this.sel.length > 1) {
          this.setSelection([d.hit]); // click on one member of a group collapses to it
        } else {
          this.positionOverlays();
        }
        return;
      }
      if (this.marquee && this.marquee.pointerId === ev.pointerId) {
        const m = this.marquee;
        this.marquee = null;
        if (m.moved) {
          this.onSelect?.(this.selected, this.sel);
          this.render();
        }
      }
    };
    this.svg.addEventListener("pointerup", endDrag);
    // The browser took the pointer away (touch scroll, palm rejection, alt-tab…): never commit.
    this.svg.addEventListener("pointercancel", (ev) => this.cancelGesture(ev.pointerId));
    // Middle-click must not trigger the browser's autoscroll puck.
    this.svg.addEventListener("mousedown", (ev) => {
      if (ev.button === 1) ev.preventDefault();
    });

    this.svg.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 400 : 1;
        // Strict split, decided only by the modifier: pinch (ctrlKey) or ⌘/Ctrl + scroll zooms,
        // plain scroll pans. Never guessed from the delta size, so a fast flick cannot flip modes.
        if (ev.ctrlKey || ev.metaKey) {
          const dy = Math.max(-25, Math.min(25, ev.deltaY * unit));
          this.zoomBy(Math.exp(-dy * 0.01), ev.clientX, ev.clientY);
        } else {
          let dx = ev.deltaX * unit;
          let dy = ev.deltaY * unit;
          if (ev.shiftKey && !dx) {
            dx = dy;
            dy = 0;
          }
          this.pan.x -= dx;
          this.pan.y -= dy;
          this.panToken = (this.panToken || 0) + 1;
          this.applyTransform();
        }
      },
      { passive: false }
    );

    window.addEventListener("resize", () => this.positionOverlays());
  }
}

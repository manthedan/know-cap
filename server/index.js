import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_LEVELS, getLevel } from "./levels/index.js";
import { WorkspaceRuntime } from "./engine/runtime.js";
import { evaluateLevelChallenges } from "./engine/evaluator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("JSON body must be an object");
          err.statusCode = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch {
        // A malformed body is the caller's mistake: answer 400, never guess at what was meant.
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

/** Static file server from public/ */
function serveStatic(pathname, res) {
  const cleanPath = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not found");
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(filePath).pipe(res);
}

/** Query params may arrive folded into the path (`/v1/search?q=raft`) and/or as a separate object. */
function splitPathQuery(rawPath, extraQuery = {}) {
  const raw = String(rawPath || "");
  const i = raw.indexOf("?");
  const query = { ...(extraQuery || {}) };
  if (i < 0) return { path: raw, query };
  for (const [k, v] of new URLSearchParams(raw.slice(i + 1))) query[k] = v;
  return { path: raw.slice(0, i), query };
}

/** Headers that describe one TCP hop or the HTTP envelope itself — never part of the learner's request. */
const UNFORWARDED_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
  "host", "content-length", "content-type", "content-encoding", "accept", "accept-encoding", "accept-language", "user-agent", "origin", "referer",
  "cookie", "cache-control", "pragma", "expect", "dnt", "priority", "x-workspace-id", "x-sim-options", "x-live-app",
]);
const HEADER_WORDS = { id: "ID", api: "API", etag: "ETag", www: "WWW" };

/** `last-event-id` -> `Last-Event-ID`, `x-api-key` -> `X-API-Key` (the casing the toy services read). */
export function canonicalHeaderName(name) {
  return String(name)
    .toLowerCase()
    .split("-")
    .map((w) => HEADER_WORDS[w] || (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join("-");
}

/** Every end-to-end header of a /sandbox request (x-*, idempotency-key, last-event-id, authorization, …). */
export function forwardableHeaders(rawHeaders = {}) {
  const out = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    const key = name.toLowerCase();
    if (UNFORWARDED_HEADERS.has(key) || key.startsWith("sec-") || key.startsWith(":") || value == null) continue;
    out[canonicalHeaderName(key)] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return out;
}

export const DEFAULT_WORKSPACE_ID = "default";
export const MAX_WORKSPACES = 20;
const cleanWorkspaceId = (v) => {
  const id = String(Array.isArray(v) ? v[0] : v || "").trim();
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(id) ? id : null;
};

export function createAppServer() {
  const initialLevel = getLevel("07-job-scheduler");

  // One isolated runtime per browser tab: workspaceId -> { runtime, lastActive }. Two tabs on two
  // levels never share SQLite databases, faults or queues.
  const workspaces = new Map();
  const sseClients = new Map(); // response -> workspaceId
  let activeSeq = 0;
  let lastActiveId = DEFAULT_WORKSPACE_ID;

  const MAX_SSE_BUFFER_BYTES = 512 * 1024;
  let sseSeq = 0;
  let heartbeat = null;
  const stopHeartbeat = () => {
    clearInterval(heartbeat);
    heartbeat = null;
  };
  const dropSseClient = (client, { end = false } = {}) => {
    sseClients.delete(client);
    try {
      if (end && !client.writableEnded && !client.destroyed) client.end();
      else if (!client.destroyed) client.destroy();
    } catch {
      // ignore socket teardown races
    }
    if (!sseClients.size) stopHeartbeat();
  };
  const safeWriteSse = (client, payload) => {
    if (client.writableEnded || client.destroyed || client.writableLength > MAX_SSE_BUFFER_BYTES) {
      dropSseClient(client);
      return false;
    }
    try {
      client.write(payload);
      if (client.writableLength > MAX_SSE_BUFFER_BYTES) {
        dropSseClient(client);
        return false;
      }
      return true;
    } catch {
      dropSseClient(client);
      return false;
    }
  };
  const broadcast = (workspaceId, event, data) => {
    if (!sseClients.size) return;
    const frame = `id: ${++sseSeq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [client, id] of [...sseClients.entries()]) {
      if (id === workspaceId) safeWriteSse(client, frame);
    }
  };

  const hasListeners = (id) => [...sseClients.values()].includes(id);
  const pruneWorkspaces = (keepId) => {
    if (workspaces.size <= MAX_WORKSPACES) return;
    // Oldest first; a tab that is still listening is only evicted when nothing idle is left.
    const idle = [...workspaces.entries()].filter(([id]) => id !== keepId).sort((a, b) => hasListeners(a[0]) - hasListeners(b[0]) || a[1].lastActive - b[1].lastActive);
    while (workspaces.size > MAX_WORKSPACES && idle.length) {
      const [id, entry] = idle.shift();
      // Notify and close any EventSource still listening to the evicted workspace so the tab re-syncs
      const evictFrame = `id: ${++sseSeq}\nevent: evicted\ndata: ${JSON.stringify({ workspaceId: id, reason: "evicted" })}\n\n`;
      for (const [client, cid] of [...sseClients.entries()]) {
        if (cid === id) {
          safeWriteSse(client, evictFrame);
          dropSseClient(client, { end: true });
        }
      }
      entry.runtime.closeAllSqlite();
      workspaces.delete(id);
      if (lastActiveId === id) lastActiveId = keepId;
    }
  };
  /** Runtime for a workspace id, created on first use. `touch` marks it as the most recently active. */
  const workspaceFor = (id, { touch = true } = {}) => {
    let entry = workspaces.get(id);
    if (!entry) {
      entry = { runtime: new WorkspaceRuntime(initialLevel.starterGraph, initialLevel.id), lastActive: 0 };
      workspaces.set(id, entry);
      pruneWorkspaces(id);
    }
    if (touch) {
      entry.lastActive = ++activeSeq;
      lastActiveId = id;
    }
    return entry.runtime;
  };
  const replaceRuntime = (id, runtime) => {
    workspaces.get(id)?.runtime.closeAllSqlite();
    workspaces.set(id, { runtime, lastActive: ++activeSeq });
    lastActiveId = id;
    pruneWorkspaces(id);
    return runtime;
  };
  const explicitId = (req, url) => cleanWorkspaceId(req.headers["x-workspace-id"]) || cleanWorkspaceId(url.searchParams.get("workspaceId"));

  const server = http.createServer(async (req, res) => {
    try {
      // Parse against a fixed local base inside the error boundary so malformed Host headers never crash the server.
      let url;
      try {
        url = new URL(req.url || "/", "http://127.0.0.1");
      } catch {
        return sendJson(res, 400, { ok: false, error: "Invalid request URL" });
      }
      const pathname = url.pathname;

      // Live HTTP sandbox proxy: curl http://127.0.0.1:4242/sandbox/v1/... (and Live Mini-Apps)
      if (pathname.startsWith("/sandbox/")) {
        const subPath = pathname.slice("/sandbox".length);
        const body = req.method === "GET" || req.method === "HEAD" ? {} : await readBody(req);
        let simOptions = {};
        if (req.headers["x-sim-options"]) {
          try {
            const parsed = JSON.parse(String(req.headers["x-sim-options"]));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return sendJson(res, 400, { ok: false, error: "X-Sim-Options header must be a JSON object" });
            }
            simOptions = parsed;
          } catch {
            return sendJson(res, 400, { ok: false, error: "Invalid X-Sim-Options JSON header" });
          }
        }
        const query = Object.fromEntries(url.searchParams.entries());
        // A bare terminal curl lands in the most recently active tab; X-Workspace-Id pins one.
        const headerId = cleanWorkspaceId(req.headers["x-workspace-id"]);
        const workspaceId = headerId || (workspaces.has(lastActiveId) ? lastActiveId : DEFAULT_WORKSPACE_ID);
        const workspace = workspaceFor(workspaceId, { touch: false });
        const headers = forwardableHeaders(req.headers);

        const trace = workspace.sendRequest({
          method: req.method,
          path: subPath,
          headers,
          body,
          query,
          simOptions,
        });
        const source = req.headers["x-live-app"] ? "app" : "sandbox";
        broadcast(workspaceId, "traffic", { source, workspaceId, levelId: workspace.levelId, trace, state: workspace.getLiveState() });
        return sendJson(res, trace.status, {
          ...trace.response,
          _traceId: trace.traceId,
          _hops: trace.hops.length,
          _latencyMs: trace.totalLatencyMs,
          _violations: trace.violations,
        });
      }

      const workspaceId = explicitId(req, url) || DEFAULT_WORKSPACE_ID;

      if (pathname === "/api/workspace/events" && req.method === "GET") {
        const workspace = workspaceFor(workspaceId, { touch: false });
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`retry: 2000\nevent: ready\ndata: ${JSON.stringify({ workspaceId, levelId: workspace.levelId })}\n\n`);
        sseClients.set(res, workspaceId);
        if (!heartbeat) {
          heartbeat = setInterval(() => {
            for (const client of [...sseClients.keys()]) safeWriteSse(client, ": ping\n\n");
          }, 20000);
          heartbeat.unref?.();
        }
        const cleanup = () => {
          sseClients.delete(res);
          if (!sseClients.size) stopHeartbeat();
        };
        req.on("close", cleanup);
        res.on("close", cleanup);
        res.on("error", cleanup);
        return;
      }

      if (pathname === "/api/levels" && req.method === "GET") {
        return sendJson(res, 200, { levels: ALL_LEVELS });
      }

      if (pathname === "/api/workspace/load" && req.method === "POST") {
        const body = await readBody(req);
        const level = getLevel(body.levelId || "07-job-scheduler");
        const mode = body.variant === "solution" && level.solutionGraph ? "solution" : "starter";
        const graph = body.graph || (mode === "solution" ? level.solutionGraph : level.starterGraph);
        const workspace = replaceRuntime(workspaceId, new WorkspaceRuntime(graph, level.id));
        const liveState = workspace.getLiveState();
        broadcast(workspaceId, "workspace", { workspaceId, levelId: level.id, state: liveState });
        return sendJson(res, 200, {
          ok: true,
          workspaceId,
          level,
          variant: mode,
          graph: workspace.graph,
          state: liveState,
        });
      }

      if (!pathname.startsWith("/api/workspace/")) return serveStatic(pathname, res);

      if (pathname === "/api/workspace/state" && req.method === "GET") {
        const workspace = workspaceFor(workspaceId);
        return sendJson(res, 200, {
          graph: workspace.graph,
          state: workspace.getLiveState(),
        });
      }

      // Read and validate body BEFORE acquiring workspace so eviction/replace while the body
      // arrives can never resume against a closed SQLite runtime.
      if (pathname === "/api/workspace/sync" && req.method === "POST") {
        const body = await readBody(req);
        const workspace = workspaceFor(workspaceId);
        if (body.levelId) workspace.levelId = body.levelId;
        workspace.syncGraph(body.graph, { resetState: Boolean(body.resetState) });
        return sendJson(res, 200, {
          ok: true,
          graph: workspace.graph,
          state: workspace.getLiveState(),
        });
      }

      if (pathname === "/api/workspace/request" && req.method === "POST") {
        const body = await readBody(req);
        const workspace = workspaceFor(workspaceId);
        if (body.graph) workspace.syncGraph(body.graph, { resetState: false });
        const target = splitPathQuery(body.path || "/v1/items", body.query);
        const trace = workspace.sendRequest({
          clientId: body.clientId,
          method: body.method || "POST",
          path: target.path,
          headers: body.headers || {},
          body: body.body || {},
          query: target.query,
          simOptions: body.simOptions || {},
        });
        return sendJson(res, 200, {
          ok: true,
          trace,
          state: workspace.getLiveState(),
        });
      }

      if (pathname === "/api/workspace/burst" && req.method === "POST") {
        const body = await readBody(req);
        let rawCount = 6;
        if (body.count !== undefined) {
          const parsedCount = Number(body.count);
          if (!Number.isInteger(parsedCount) || parsedCount < 1) {
            return sendJson(res, 400, { ok: false, error: "count must be a positive integer" });
          }
          rawCount = parsedCount;
        }
        const count = Math.min(20, Math.max(2, rawCount));
        const workspace = workspaceFor(workspaceId);
        if (body.graph) workspace.syncGraph(body.graph, { resetState: false });
        const target = splitPathQuery(body.path || "/v1/items", body.query);
        const traces = [];
        for (let i = 1; i <= count; i++) {
          const reqBody = { ...(body.body || {}) };
          if (body.varyOwner) reqBody.owner_id = `buyer_${i}`;
          if (body.varyJobId) reqBody.job_id = `burst_${Date.now()}_${i}`;
          traces.push(
            workspace.sendRequest({
              clientId: body.clientId,
              method: body.method || "POST",
              path: target.path,
              headers: body.headers || {},
              body: reqBody,
              query: target.query,
              simOptions: {
                ...(body.simOptions || {}),
                flashSaleRank: body.flashSale ? i : undefined,
              },
            })
          );
        }
        return sendJson(res, 200, {
          ok: true,
          count,
          traces,
          lastTrace: traces[traces.length - 1],
          state: workspace.getLiveState(),
        });
      }

      if (pathname === "/api/workspace/fault" && req.method === "POST") {
        const body = await readBody(req);
        const workspace = workspaceFor(workspaceId);
        if (body.clearAll) {
          workspace.clearAllFaults();
        } else if (body.nodeId) {
          workspace.setFault(body.nodeId, body.patch || {});
        }
        return sendJson(res, 200, { ok: true, state: workspace.getLiveState() });
      }

      // 1-click micro-probe on ONE component of THIS workspace (flush a cache, reclaim leases, …).
      if (pathname === "/api/workspace/probe" && req.method === "POST") {
        const body = await readBody(req);
        const workspace = workspaceFor(workspaceId);
        const result = workspace.probe(String(body.nodeId || ""), String(body.action || ""));
        return sendJson(res, result.ok ? 200 : 400, { ...result, workspaceId, state: workspace.getLiveState() });
      }

      if (pathname === "/api/workspace/schema" && req.method === "POST") {
        const body = await readBody(req);
        const workspace = workspaceFor(workspaceId);
        const result = workspace.applyNodeSchema(body.nodeId, body.schemaSql || "", body.seedSql);
        const liveState = workspace.getLiveState();
        if (result.ok) broadcast(workspaceId, "workspace", { workspaceId, levelId: workspace.levelId, state: liveState });
        return sendJson(res, result.ok ? 200 : 400, {
          ...result,
          state: liveState,
        });
      }

      if (pathname === "/api/workspace/query" && req.method === "POST") {
        const body = await readBody(req);
        const workspace = workspaceFor(workspaceId);
        const result = workspace.querySqlite(body.nodeId, body.sql || "");
        return sendJson(res, result.ok ? 200 : 400, {
          ...result,
          state: workspace.getLiveState(),
        });
      }

      if (pathname === "/api/workspace/evaluate" && req.method === "POST") {
        const body = await readBody(req);
        const workspace = workspaceFor(workspaceId);
        const levelId = body.levelId || workspace.levelId;
        const graph = body.graph || workspace.graph;
        const report = evaluateLevelChallenges(levelId, graph);
        return sendJson(res, 200, report);
      }

      return sendJson(res, 404, { ok: false, error: "Unknown workspace endpoint" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err.statusCode || 500, { ok: false, error: String(err.message || err) });
      }
    }
  });

  server.on("close", () => {
    stopHeartbeat();
    for (const entry of workspaces.values()) entry.runtime.closeAllSqlite();
    workspaces.clear();
  });

  // An open EventSource would otherwise keep `server.close()` waiting forever.
  const closeServer = server.close.bind(server);
  server.close = (cb) => {
    stopHeartbeat();
    for (const client of [...sseClients.keys()]) {
      try {
        if (client.writableLength > 0) client.destroy();
        else client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    return closeServer(cb);
  };

  return server;
}

// Start directly when executed via `node server/index.js`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const PORT = Number(process.env.PORT || 4242);
  const HOST = process.env.HOST || "127.0.0.1";
  const server = createAppServer();
  server.listen(PORT, HOST, () => {
    console.log(`Know CAP running at http://${HOST}:${PORT}`);
  });
}

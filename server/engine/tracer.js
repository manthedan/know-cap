import crypto from "node:crypto";

/**
 * Records a live hop-by-hop trace of a request flowing through canvas nodes & edges.
 * Each hop produces an animated packet frame + detailed SQL/KV/Queue/HTTP metadata.
 */
export class TraceRecorder {
  constructor(requestMeta = {}) {
    this.traceId = `tr_${crypto.randomBytes(4).toString("hex")}`;
    this.startedAt = Date.now();
    this.request = requestMeta;
    this.hops = [];
    this.totalLatencyMs = 0;
    this.status = 200;
    this.response = null;
    this.violations = [];
  }

  addHop({
    fromId = null,
    toId,
    edgeId = null,
    action,
    protocol = "HTTP",
    status = "ok", // "ok" | "warn" | "error" | "cached" | "dropped"
    latencyMs = 4,
    payload = null,
    sql = null,
    detail = "",
  }) {
    const hop = {
      index: this.hops.length,
      fromId,
      toId,
      edgeId,
      action,
      protocol,
      status,
      latencyMs: Math.max(0, Math.round(latencyMs)),
      payload,
      sql,
      detail,
      offsetMs: this.totalLatencyMs,
    };
    this.totalLatencyMs += hop.latencyMs;
    this.hops.push(hop);
    return hop;
  }

  addViolation(code, message) {
    this.violations.push({ code, message });
  }

  finish(status, response) {
    this.status = status;
    this.response = response;
    return this.toJSON();
  }

  toJSON() {
    return {
      traceId: this.traceId,
      startedAt: this.startedAt,
      request: this.request,
      status: this.status,
      totalLatencyMs: this.totalLatencyMs,
      hops: this.hops,
      response: this.response,
      violations: this.violations,
    };
  }
}

/**
 * Helper to query the current canvas topology graph.
 */
export class TopologyGraph {
  constructor(graph = { nodes: [], edges: [] }) {
    this.nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    this.edges = Array.isArray(graph.edges) ? graph.edges : [];
    this.nodeMap = new Map(this.nodes.map((n) => [n.id, n]));
  }

  getNode(id) {
    return this.nodeMap.get(id) || null;
  }

  byType(type) {
    return this.nodes.filter((n) => n.type === type);
  }

  outgoing(nodeId, targetTypes = null) {
    const edges = this.edges.filter((e) => e.from === nodeId);
    const matches = [];
    for (const edge of edges) {
      const target = this.nodeMap.get(edge.to);
      if (!target) continue;
      if (!targetTypes || targetTypes.includes(target.type)) {
        matches.push({ edge, node: target });
      }
    }
    return matches;
  }

  incoming(nodeId, sourceTypes = null) {
    const edges = this.edges.filter((e) => e.to === nodeId);
    const matches = [];
    for (const edge of edges) {
      const source = this.nodeMap.get(edge.from);
      if (!source) continue;
      if (!sourceTypes || sourceTypes.includes(source.type)) {
        matches.push({ edge, node: source });
      }
    }
    return matches;
  }

  /**
   * BFS to find reachable nodes of given type(s) starting from `startId`.
   * Returns { node, path: [{ edge, from, to }] } for each match (shortest path).
   */
  findReachable(startId, targetTypes) {
    const visited = new Set([startId]);
    const queue = [{ id: startId, path: [] }];
    const results = [];

    while (queue.length > 0) {
      const cur = queue.shift();
      for (const { edge, node } of this.outgoing(cur.id)) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        const nextPath = [...cur.path, { edge, from: cur.id, to: node.id }];
        if (targetTypes.includes(node.type)) {
          results.push({ node, path: nextPath });
        }
        queue.push({ id: node.id, path: nextPath });
      }
    }
    return results;
  }
}

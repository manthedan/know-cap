// Caption-aware layout breathing room. Pure (no DOM): shared by the level loader and the tests.
import { routeGraphEdges, placeLabel, NODE_W, NODE_H } from "./canvas.js";

const GRID = 12;
const snap = (v) => Math.round(v / GRID) * GRID;
const hits = (r, list) => list.some((n) => r.x1 < n.x2 && r.x2 > n.x1 && r.y1 < n.y2 && r.y2 > n.y1);

/** How many captions of a graph end up shortened or colliding when placed on their wires. */
export function captionProblems(graph) {
  const routes = routeGraphEdges(graph.nodes, graph.edges);
  const rects = graph.nodes.map((n) => ({ x1: n.x, y1: n.y, x2: n.x + NODE_W, y2: n.y + NODE_H + 4 }));
  const placed = [];
  let truncated = 0;
  let overlapping = 0;
  for (const e of graph.edges) {
    const pts = routes.get(e.id);
    if (!pts || !e.label) continue;
    const label = e.label.length > 22 ? `${e.label.slice(0, 21)}…` : e.label;
    const pos = placeLabel(pts, label, rects, placed);
    if (hits(pos.rect, rects) || hits(pos.rect, placed)) overlapping++;
    else if (pos.text !== label) truncated++;
    placed.push(pos.rect);
  }
  return { truncated, overlapping, score: overlapping * 10 + truncated };
}

export function scaleLayout(graph, fx, fy) {
  return { ...graph, nodes: graph.nodes.map((n) => ({ ...n, x: snap(n.x * fx), y: snap(n.y * fy) })) };
}

// Smallest first, widening before heightening: the stage is short on width, never on height, so
// every extra step of horizontal spread costs default zoom (and therefore legibility).
const SPREADS = [
  [1, 1],
  [1.05, 1],
  [1.1, 1],
  [1.15, 1],
  [1.15, 1.05],
  [1.2, 1.05],
  [1.2, 1.1],
  [1.25, 1.1],
  [1.3, 1.1],
  [1.3, 1.15],
  [1.35, 1.15],
  [1.4, 1.2],
];

/**
 * Give a set of graphs that share one layout (a level's baseline + reference) the smallest
 * uniform spread at which every wire caption fits attached to its own wire, in full, without
 * covering a card. Tight 40px gaps cannot hold "POST /v1/jobs"; spreading the columns can.
 */
export function spreadForCaptions(graphs) {
  const list = graphs.filter(Boolean);
  let best = null;
  for (const [fx, fy] of SPREADS) {
    const scaled = list.map((g) => scaleLayout(g, fx, fy));
    const score = scaled.reduce((s, g) => s + captionProblems(g).score, 0);
    if (!best || score < best.score) best = { fx, fy, score, scaled };
    if (score === 0) break;
  }
  let i = 0;
  return graphs.map((g) => (g ? best.scaled[i++] : g));
}

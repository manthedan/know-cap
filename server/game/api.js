import { getLevel } from "../levels/index.js";
import { GAME_LEVELS, ROTATION, DIFFICULTIES, PERKS, MODIFIERS } from "./content.js";
import { GameSession, inheritedGraph, isGameLevel, TICKS_PER_SEC } from "./session.js";

export const MAX_SHIFTS = 16;
const IDLE_MS = 15 * 60 * 1000;

function catalog() {
  const levels = {};
  for (const [id, def] of Object.entries(GAME_LEVELS)) {
    const level = getLevel(id);
    const g = inheritedGraph(level);
    levels[id] = {
      id,
      code: level.code,
      title: level.title,
      axis: level.axis,
      invariant: level.invariant,
      prompt: level.prompt,
      scale: level.scaleNumbers || [],
      codename: def.codename,
      tagline: def.tagline,
      graph: {
        nodes: g.nodes.map((n) => ({ id: n.id, type: n.type, label: n.label, x: n.x, y: n.y })),
        edges: g.edges.map((e) => ({ id: e.id, from: e.from, to: e.to })),
      },
      incidents: def.incidents.map((i) => ({ id: i.id, name: i.name, mono: i.mono, intel: i.intel, why: i.why, counters: i.counters })),
      cards: def.cards.map((c) => ({ id: c.id, name: c.name, mono: c.mono, family: c.family, cost: c.cost, kind: c.kind, bonus: Boolean(c.bonus), blurb: c.blurb, teach: c.teach })),
    };
  }
  return {
    ticksPerSec: TICKS_PER_SEC,
    rotation: ROTATION,
    levels,
    difficulties: Object.values(DIFFICULTIES).map((d) => ({ id: d.id, name: d.name, blurb: d.blurb, scoreMult: d.scoreMult })),
    perks: Object.values(PERKS).map((p) => ({ id: p.id, name: p.name, mono: p.mono, blurb: p.blurb, risk: Boolean(p.risk), mult: p.mult || null })),
    modifiers: Object.values(MODIFIERS).map((m) => ({ id: m.id, name: m.name, mono: m.mono, mult: m.mult, blurb: m.blurb })),
  };
}

/**
 * HTTP surface of the on-call game. The client owns the clock (it asks for the next tick), the
 * server owns every outcome — so a shift can be paused, sped up, or replayed from its seed.
 */
export function createGameApi({ readBody, sendJson }) {
  const shifts = new Map();
  const cachedCatalog = catalog();

  const prune = () => {
    const now = Date.now();
    for (const [id, s] of shifts) {
      if (s.over || now - s.lastActive > IDLE_MS) {
        s.close();
        shifts.delete(id);
      }
    }
    while (shifts.size >= MAX_SHIFTS) {
      const oldest = [...shifts.values()].sort((a, b) => a.lastActive - b.lastActive)[0];
      oldest.close();
      shifts.delete(oldest.id);
    }
  };
  const find = (sid) => shifts.get(String(sid || "")) || null;
  const gone = (res) => sendJson(res, 410, { ok: false, error: "Shift not found (it ended or expired)" });

  async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith("/api/game/")) return false;

    if (p === "/api/game/catalog" && req.method === "GET") {
      sendJson(res, 200, cachedCatalog);
      return true;
    }
    if (p === "/api/game/inspect" && req.method === "GET") {
      const s = find(url.searchParams.get("sid"));
      if (!s) return gone(res), true;
      const out = s.inspect(String(url.searchParams.get("nodeId") || ""));
      sendJson(res, out.ok ? 200 : 404, out);
      return true;
    }
    if (req.method !== "POST") {
      sendJson(res, 404, { ok: false, error: "Unknown game endpoint" });
      return true;
    }
    const body = await readBody(req);

    if (p === "/api/game/start") {
      if (!isGameLevel(body.levelId)) return sendJson(res, 400, { ok: false, error: "Unknown service" }), true;
      if (body.difficulty && !DIFFICULTIES[body.difficulty]) return sendJson(res, 400, { ok: false, error: "Unknown difficulty" }), true;
      prune();
      const s = new GameSession({
        levelId: body.levelId,
        difficulty: body.difficulty || "senior",
        seed: body.seed ?? null,
        perks: Array.isArray(body.perks) ? body.perks.map(String).slice(0, 12) : [],
        modifiers: Array.isArray(body.modifiers) ? body.modifiers.map(String).slice(0, 12) : [],
        budget: body.budget ?? 100,
      });
      shifts.set(s.id, s);
      sendJson(res, 200, { ok: true, state: s.view(), graph: s.graphView(), bounds: s.bounds() });
      return true;
    }

    const s = find(body.sid);
    if (!s) return gone(res), true;

    if (p === "/api/game/step") {
      const steps = Math.min(4, Math.max(1, Number.parseInt(body.steps, 10) || 1));
      const events = [];
      for (let i = 0; i < steps && !s.over; i++) events.push(...s.step());
      sendJson(res, 200, { ok: true, events, state: s.view() });
      if (s.over) shifts.delete(s.id);
      return true;
    }
    if (p === "/api/game/play") {
      const result = s.play(String(body.cardId || ""), String(body.nodeId || ""));
      sendJson(res, 200, { ok: true, result, state: s.view() });
      return true;
    }
    if (p === "/api/game/rollback") {
      const result = s.rollback(String(body.cardId || ""));
      sendJson(res, 200, { ok: true, result, state: s.view() });
      return true;
    }
    if (p === "/api/game/hint") {
      const result = s.hint(String(body.incidentId || ""));
      sendJson(res, 200, { ok: true, result, state: s.view() });
      return true;
    }
    if (p === "/api/game/quit") {
      s.close();
      shifts.delete(s.id);
      sendJson(res, 200, { ok: true });
      return true;
    }
    sendJson(res, 404, { ok: false, error: "Unknown game endpoint" });
    return true;
  }

  return {
    handle,
    size: () => shifts.size,
    closeAll() {
      for (const s of shifts.values()) s.close();
      shifts.clear();
    },
  };
}

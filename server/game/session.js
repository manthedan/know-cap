import crypto from "node:crypto";
import { getLevel, LEVEL_BY_ID } from "../levels/index.js";
import { WorkspaceRuntime } from "../engine/runtime.js";
import { GAME_LEVELS, DIFFICULTIES, PERKS, MODIFIERS } from "./content.js";
import { runIncident, slimTrace } from "./incidents.js";

/** The shift clock: two simulation ticks per second of play at 1× speed. */
export const TICKS_PER_SEC = 2;
const LEAD_IN = 40; // quiet ticks before the first page
const STORM_GAP = 8; // ticks between strikes in the finale
const TAIL = 20; // ticks after the last strike
const WRONG_DROP_COOLDOWN = 5;
const ROLLBACK_TICKS = 3;
const SLOW_MS = 100; // a request slower than this still succeeds, but earns less the slower it gets
const slowCredit = (ms) => (ms < SLOW_MS ? 1 : Math.max(0.3, 1 - ms / 700));
const BASE = { hit: 14, stormHit: 9, reHit: 6, burn: 0.45, minHealth: 0.35 };
const NO_FAULT = { crashed: false, latencyMs: 0, pausedMs: 0, dropRate: 0, partitioned: false };

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(arr, rng) {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const clone = (x) => JSON.parse(JSON.stringify(x));

/**
 * The naive architecture the player inherits, laid out on the reference architecture's grid so a
 * component added by a patch card always lands in a free slot.
 */
export function inheritedGraph(level) {
  const g = clone(level.starterGraph);
  const ref = new Map((level.solutionGraph?.nodes || []).map((n) => [n.id, n]));
  for (const n of g.nodes) {
    const r = ref.get(n.id);
    if (r) {
      n.x = r.x;
      n.y = r.y;
    }
  }
  return g;
}

export function applyCard(graph, level, cardId) {
  const card = GAME_LEVELS[level.id].cards.find((c) => c.id === cardId);
  if (!card) throw new Error(`Unknown card ${cardId}`);
  card.apply(graph, level);
  return graph;
}

export function shiftParams(difficultyId = "senior", perkIds = [], modifierIds = []) {
  const d = DIFFICULTIES[difficultyId] || DIFFICULTIES.senior;
  const p = { ...d, difficulty: d.id, deployMult: 1, startEnergy: 6, energyCap: 16, discount: 0, stormGap: STORM_GAP, noHints: false, startDecoys: 0, healBetween: 20 };
  for (const id of perkIds) PERKS[id]?.mod(p);
  for (const id of modifierIds) MODIFIERS[id]?.mod(p);
  p.scoreMult = Math.round(p.scoreMult * 100) / 100;
  return p;
}

export function isGameLevel(levelId) {
  return Boolean(GAME_LEVELS[levelId] && LEVEL_BY_ID.has(levelId));
}

export class GameSession {
  constructor({ levelId, difficulty = "senior", seed = null, perks = [], modifiers = [], budget = 100 } = {}) {
    if (!isGameLevel(levelId)) throw Object.assign(new Error(`Unknown service "${levelId}"`), { statusCode: 400 });
    this.id = `shift_${crypto.randomBytes(6).toString("hex")}`;
    this.level = getLevel(levelId);
    this.def = GAME_LEVELS[levelId];
    this.perks = perks.filter((id) => PERKS[id]);
    this.modifiers = modifiers.filter((id) => MODIFIERS[id]);
    this.params = shiftParams(difficulty, this.perks, this.modifiers);
    this.seed = Number.isFinite(Number(seed)) && seed !== null ? Number(seed) >>> 0 : crypto.randomBytes(4).readUInt32LE(0);
    this.rng = mulberry32(this.seed);
    this.trafficRng = mulberry32(this.seed ^ 0x9e3779b9);

    this.graph = inheritedGraph(this.level);
    this.graphRev = 1;
    this.runtime = new WorkspaceRuntime(this.graph, this.level.id);

    this.tick = 0;
    this.seq = 0;
    this.t0 = Date.now();
    this.budget = Math.max(1, Math.min(100, Number(budget) || 100));
    this.startBudget = this.budget;
    this.energy = this.params.startEnergy;
    this.raw = 0; // unmultiplied score
    this.combo = 0;
    this.bestCombo = 0;
    this.health = 1;
    this.over = null;
    this.lastActive = Date.now();

    const hand = this.params.difficulty === "junior" ? [...this.def.cards] : shuffled(this.def.cards, this.rng);
    this.hand = hand.map((card) => ({ card, state: "ready", until: 0, startedAt: 0, nodeId: null, hinted: false }));
    this.schedule = this.buildSchedule();
    this.total = this.schedule[this.schedule.length - 1].at + TAIL;
    this.stormAt = this.schedule.find((e) => e.phase === "storm").at;

    this.open = new Map(); // incidentId -> { since, summary, hinted }
    this.liveFaults = new Map(); // incidentId -> { node, patch, until }
    this.decoyPhase = new Map(); // cardId -> "" | "down" | "cron"
    this.stats = { served: 0, failed: 0, shed: 0, slow: 0, retries: 0, dupes: 0, defended: 0, breached: 0, mitigated: 0, hints: 0, wrongDrops: 0, decoys: 0, rollbacks: 0 };
    this.deployLog = [];
    this.incidentLog = [];

    // Inherited Tech Debt / Ship on Friday: start the shift with live bad deploy(s) already in prod.
    if (this.params.startDecoys > 0) {
      const decoys = shuffled(this.hand.filter((h) => h.card.kind === "decoy" && h.state === "ready"), this.rng);
      for (const h of decoys.slice(0, this.params.startDecoys)) {
        h.nodeId = this.assistTargets(h.card)[0];
        h.state = "installed";
        h.installedAt = 0;
        h.inherited = true;
        this.deployLog.push({ tick: 0, cardId: h.card.id, name: h.card.name, nodeId: h.nodeId, decoy: true, inherited: true });
      }
      this.applyFaults([]);
    }
  }

  buildSchedule() {
    const incs = this.def.incidents;
    const main = this.params.difficulty === "junior" ? incs : shuffled(incs, this.rng);
    const entries = main.map((inc, i) => ({ key: `${inc.id}#1`, id: inc.id, phase: "main", at: LEAD_IN + i * this.params.gap, state: "pending" }));
    const stormAt = entries[entries.length - 1].at + Math.round(this.params.gap * 0.85);
    shuffled(incs, this.rng).forEach((inc, i) => entries.push({ key: `${inc.id}#2`, id: inc.id, phase: "storm", at: stormAt + i * this.params.stormGap, state: "pending" }));
    return entries;
  }

  incident(id) {
    return this.def.incidents.find((i) => i.id === id);
  }

  /** Drop targets shown on Shadow difficulty. A decoy gets a plausible-looking one so it has no tell. */
  assistTargets(card) {
    if (card.targets !== "*") return card.targets;
    for (const type of card.lure || []) {
      const node = this.graph.nodes.find((n) => n.type === type);
      if (node) return [node.id];
    }
    return [this.graph.nodes[1]?.id || this.graph.nodes[0].id];
  }

  /** Every component a played card touches: where it was dropped plus the rest of its fleet. */
  affected(h) {
    if (!h.nodeId) return [];
    const ids = new Set(this.graph.nodes.map((n) => n.id));
    return [...new Set([h.nodeId, ...(h.card.fleet || [])])].filter((id) => ids.has(id));
  }

  /** Bad deploys that are still live (a rollback in progress keeps hurting until it lands). */
  activeDecoys() {
    return this.hand.filter((h) => h.card.kind === "decoy" && (h.state === "installed" || h.state === "reverting"));
  }

  nodeLabel(id) {
    return this.graph.nodes.find((n) => n.id === id)?.label || id;
  }

  sideEffect(h) {
    return (h.card.side || "").replace("{node}", this.nodeLabel(h.nodeId));
  }

  costOf(card) {
    return Math.max(1, card.cost - this.params.discount);
  }

  get mult() {
    return Math.min(3, 1 + this.combo * 0.25);
  }

  get score() {
    return Math.max(0, Math.round(this.raw * this.params.scoreMult));
  }

  /* ------------------------------------------------------------ player actions */

  /** Drop a patch card on a node. Returns { ok, ... } and never throws for a bad play. */
  play(cardId, nodeId) {
    this.lastActive = Date.now();
    if (this.over) return { ok: false, reason: "over" };
    const h = this.hand.find((x) => x.card.id === cardId);
    if (!h) return { ok: false, reason: "unknown_card" };
    if (h.state !== "ready") return { ok: false, reason: h.state };
    const node = this.graph.nodes.find((n) => n.id === nodeId);
    if (!node) return { ok: false, reason: "unknown_node" };
    const cost = this.costOf(h.card);
    if (this.energy + 1e-9 < cost) return { ok: false, reason: "energy", need: cost };

    const targets = h.card.targets;
    if (targets !== "*" && !targets.includes(nodeId)) {
      h.state = "cooldown";
      h.until = this.tick + WRONG_DROP_COOLDOWN;
      this.stats.wrongDrops += 1;
      return { ok: false, reason: "wrong_target", tip: h.card.wrongTip, cardId, nodeId };
    }
    this.energy -= cost;
    h.state = "deploying";
    h.nodeId = nodeId;
    h.startedAt = this.tick;
    h.until = this.tick + Math.max(2, Math.round(h.card.deploy * this.params.deployMult));
    return { ok: true, cardId, nodeId, until: h.until, cost };
  }

  /** Roll a bad deploy back. Only decoys can be reverted; it takes a moment and clears the side effect. */
  rollback(cardId) {
    this.lastActive = Date.now();
    if (this.over) return { ok: false, reason: "over" };
    const h = this.hand.find((x) => x.card.id === cardId);
    if (!h) return { ok: false, reason: "unknown_card" };
    if (h.card.kind !== "decoy") return { ok: false, reason: "not_a_bad_deploy" };
    if (h.state !== "installed") return { ok: false, reason: h.state };
    h.state = "reverting";
    h.startedAt = this.tick;
    h.until = this.tick + ROLLBACK_TICKS;
    return { ok: true, cardId, nodeId: h.nodeId, until: h.until };
  }

  /** Pay for the runbook: names the patch(es) that would close an open incident. */
  hint(incidentId) {
    this.lastActive = Date.now();
    if (this.params.noHints) return { ok: false, reason: "no_hints" };
    const open = this.open.get(incidentId);
    const inc = this.incident(incidentId);
    if (!open || !inc) return { ok: false, reason: "not_open" };
    const installed = new Set(this.hand.filter((h) => h.state === "installed" || h.state === "deploying").map((h) => h.card.id));
    const missing = inc.counters.map((set) => set.filter((id) => !installed.has(id))).sort((a, b) => a.length - b.length)[0];
    if (!open.hinted) {
      open.hinted = true;
      this.stats.hints += 1;
      if (!this.params.freeHints) this.raw -= 120;
    }
    const cards = missing.map((id) => this.def.cards.find((c) => c.id === id));
    for (const h of this.hand) if (missing.includes(h.card.id)) h.hinted = true;
    return { ok: true, incidentId, why: inc.why, cards: cards.map((c) => ({ id: c.id, name: c.name, targets: c.targets })) };
  }

  /* ------------------------------------------------------------ simulation */

  step() {
    this.lastActive = Date.now();
    const events = [];
    if (this.over) return events;
    this.tick += 1;

    // 1 · rollouts that finish this tick mutate the real architecture
    let deployed = false;
    for (const h of this.hand) {
      if (h.state === "cooldown" && this.tick >= h.until) h.state = "ready";
      if (h.state === "reverting" && this.tick >= h.until) {
        h.state = "rolledback";
        h.rolledBackAt = this.tick;
        this.decoyPhase.delete(h.card.id);
        this.stats.rollbacks += 1;
        this.raw += 50;
        const log = this.deployLog.find((d) => d.cardId === h.card.id);
        if (log) log.rolledBackAfter = this.tick - h.installedAt;
        events.push({ t: "rolledback", cardId: h.card.id, name: h.card.name, nodeId: h.nodeId });
      }
      if (h.state !== "deploying" || this.tick < h.until) continue;
      h.card.apply(this.graph, this.level);
      h.state = "installed";
      h.installedAt = this.tick;
      deployed = true;
      const isDecoy = h.card.kind === "decoy";
      if (isDecoy) this.stats.decoys += 1;
      this.deployLog.push({ tick: this.tick, cardId: h.card.id, name: h.card.name, nodeId: h.nodeId, decoy: isDecoy });
      events.push({ t: "deployed", cardId: h.card.id, name: h.card.name, nodeId: h.nodeId, nodeIds: this.affected(h), decoy: isDecoy, roast: isDecoy ? h.card.roast : null, side: isDecoy ? this.sideEffect(h) : null });
    }
    if (deployed) {
      this.graphRev += 1;
      this.runtime.syncGraph(this.graph, { resetState: false });
      events.push({ t: "graph", graph: this.graphView() });
      for (const [id, open] of [...this.open.entries()]) {
        const inc = this.incident(id);
        const res = runIncident(this.level.id, inc, this.graph);
        if (!res.passed) {
          open.summary = res.summary;
          continue;
        }
        const ticksOpen = this.tick - open.since;
        this.open.delete(id);
        this.stats.mitigated += 1;
        const gain = Math.max(80, 260 - 3 * ticksOpen);
        this.raw += gain;
        this.energy = Math.min(this.params.energyCap, this.energy + 1);
        for (const e of this.schedule) if (e.id === id && e.state === "breached") Object.assign(e, { state: "mitigated", mttr: ticksOpen });
        const f = this.liveFaults.get(id);
        if (f) f.until = this.tick + 2;
        this.incidentLog.push({ tick: this.tick, id, kind: "mitigated", mttr: ticksOpen });
        events.push({ t: "mitigated", id, name: inc.name, summary: res.summary, mttr: ticksOpen, gain, strike: inc.strike, traces: res.traces });
      }
    }

    // 2 · chaos
    if (this.tick === this.stormAt) events.push({ t: "phase", phase: "storm" });
    for (const e of this.schedule) if (e.at === this.tick) this.strike(e, events);

    // 3 · faults heal
    for (const [id, f] of [...this.liveFaults.entries()]) {
      if (this.tick < f.until) continue;
      this.liveFaults.delete(id);
      events.push({ t: "fault", nodeId: f.node, on: false });
    }

    // 4 · real traffic through the live architecture (chaos + bad deploys are real faults on it)
    this.applyFaults(events);
    const decoys = this.activeDecoys();
    const fx = decoys.map((h) => h.card.effect || {});
    const retrying = fx.some((e) => e.retries);
    const n = (this.tick % 2 === 0 ? 2 : 1) + (this.tick >= this.stormAt ? 1 : 0) + fx.reduce((a, e) => a + (e.extra || 0), 0);
    const traces = [];
    const tally = { n: 0, credit: 0 };
    for (let i = 0; i < n; i++) {
      const spec = this.def.ambient(this.trafficRng, (this.seq += 1)); // seq keeps every generated id unique
      // Time-windowed components (token buckets) follow the shift clock, so 4× speed is not 4× the load.
      spec.simOptions = { ...(spec.simOptions || {}), now: this.t0 + this.tick * (1000 / TICKS_PER_SEC) };
      const first = this.sendAmbient(spec, false, tally);
      traces.push(first.slim);
      if (!retrying) continue;
      // Blind Retries ×10: the same request again (same Idempotency-Key, as a real retry would carry) —
      // once always, and twice more when it failed.
      const key = first.tr.request?.headers?.["Idempotency-Key"];
      const again = { ...spec, headers: { ...(spec.headers || {}), ...(key ? { "Idempotency-Key": key } : {}) } };
      for (let r = 0; r < (first.slim.k === "fail" ? 3 : 1) && traces.length < 9; r++) traces.push(this.sendAmbient(again, true, tally).slim);
    }
    events.push({ t: "traffic", traces });
    if (tally.n > 0) this.health = this.health * 0.7 + (tally.credit / tally.n) * 0.3;

    for (const h of decoys) {
      const e = h.card.effect || {};
      const since = this.tick - h.installedAt;
      if (e.spam && this.tick % 2 === 0) {
        const hop = traces.flatMap((t) => t.hops).find((x) => x.t === h.nodeId && x.a);
        events.push({ t: "log", nodeId: h.nodeId, line: hop ? `DEBUG [${this.nodeLabel(h.nodeId)}] ${hop.a}: ${hop.d || "ok"}` : `DEBUG [${this.nodeLabel(h.nodeId)}] heartbeat ok seq=${this.tick}` });
      }
      if (e.bill && since > 0 && since % e.bill === 0) {
        events.push({ t: "bill", cardId: h.card.id, nodeId: h.nodeId, text: `CLOUD BILL · ${this.nodeLabel(h.nodeId)} on 4× hardware: +$${(3100 + ((this.seed + since) % 17) * 113).toLocaleString("en-US")}/mo. Reliability: unchanged.` });
      }
    }

    // 5 · economy
    this.energy = Math.min(this.params.energyCap, this.energy + this.incomePerTick());
    if (this.open.size) this.budget -= this.open.size * BASE.burn * this.params.burn;

    // 6 · end of shift
    if (this.budget <= 0) {
      this.budget = 0;
      this.finish("paged_out", events);
    } else if (this.tick >= this.total) {
      this.finish("survived", events);
    }
    return events;
  }

  /** Upkeep multiplier from bad deploys (Bigger Box). */
  drag() {
    return this.activeDecoys().reduce((a, h) => a * (h.card.effect?.drag || 1), 1);
  }

  incomePerTick() {
    return this.params.income * Math.max(BASE.minHealth, this.health) * this.drag();
  }

  /**
   * One real fault per component, merged from every source: the incident's own chaos (a dead worker,
   * a slow Redis) and whatever the player's bad deploys are doing to production right now.
   */
  applyFaults(events) {
    const merged = new Map(this.graph.nodes.map((n) => [n.id, { ...NO_FAULT }]));
    this.decoyLatency = new Map(); // nodeId -> ms added by bad deploys right now
    for (const f of this.liveFaults.values()) {
      const m = merged.get(f.node);
      if (!m) continue;
      if (f.patch.crashed) m.crashed = true;
      m.latencyMs += Number(f.patch.latencyMs || 0);
    }
    for (const h of this.activeDecoys()) {
      const e = h.card.effect || {};
      const m = merged.get(h.nodeId);
      if (!m) continue;
      const since = this.tick - h.installedAt;
      let phase = "";
      let extra = e.latency || 0;
      if (e.flap && since % e.flap.every < e.flap.down) {
        m.crashed = true;
        phase = "down";
      }
      if (e.cron && since % e.cron.every >= e.cron.every - e.cron.down) {
        extra += e.cron.latency;
        phase = "cron";
      }
      if (extra) {
        m.latencyMs += extra;
        this.decoyLatency.set(h.nodeId, (this.decoyLatency.get(h.nodeId) || 0) + extra);
      }
      const prev = this.decoyPhase.get(h.card.id) || "";
      if (phase !== prev) {
        this.decoyPhase.set(h.card.id, phase);
        events.push({ t: "decoy", cardId: h.card.id, name: h.card.name, nodeId: h.nodeId, phase: phase || `${prev}_end` });
      }
    }
    for (const [id, f] of merged) this.runtime.setFault(id, f);
  }

  /** Sends one ambient request through the live runtime and scores it. */
  sendAmbient(spec, isRetry, tally) {
    let tr;
    try {
      tr = this.runtime.sendRequest(spec);
    } catch (err) {
      tr = { traceId: `tr_err_${this.tick}`, request: spec, status: 500, totalLatencyMs: 0, hops: [], violations: [{ code: "RUNTIME_ERROR", message: String(err.message) }], response: null };
    }
    const slim = slimTrace(tr);
    // The engine charges a slow component on the hops it models; make sure every request that
    // touches a component slowed by a bad deploy pays for it exactly once.
    for (const [nodeId, extra] of this.decoyLatency || []) {
      const hops = slim.hops.filter((x) => x.t === nodeId);
      if (hops.length && !hops.some((x) => x.ms >= extra)) {
        hops[0].ms += extra;
        slim.ms += extra;
      }
    }
    const good = this.def.ambientOk ? this.def.ambientOk(tr) : tr.status < 500 && tr.violations.length === 0;
    let kind = tr.status === 429 ? "shed" : !good ? "fail" : slim.ms >= SLOW_MS ? "slow" : "ok";
    if (isRetry && kind !== "shed" && kind !== "fail") {
      // A blind retry that "worked". Harmless only if the system recognised it as a repeat;
      // otherwise it is a duplicate write (a second message, a second bill, a second charge).
      const write = tr.request?.method !== "GET";
      const safe = this.def.retrySafe ? this.def.retrySafe(tr) : tr.response?.deduplicated === true;
      kind = write && !safe ? "dupe" : "retry";
    }
    if (kind === "fail" || kind === "dupe") {
      tally.n += 1;
      this.stats.failed += kind === "fail" ? 1 : 0;
      this.stats.dupes += kind === "dupe" ? 1 : 0;
    } else if (kind === "shed") {
      this.stats.shed += 1;
    } else if (kind !== "retry") {
      tally.n += 1;
      tally.credit += slowCredit(slim.ms);
      this.stats.served += 1;
      if (kind === "slow") this.stats.slow += 1;
      this.raw += kind === "slow" ? 1 : 3;
    }
    if (isRetry) this.stats.retries += 1;
    slim.k = kind;
    return { tr, slim };
  }

  strike(entry, events) {
    const inc = this.incident(entry.id);
    const storm = entry.phase === "storm";
    const res = runIncident(this.level.id, inc, this.graph);
    const already = this.open.has(inc.id);
    let hit = 0;
    let gain = 0;
    if (res.passed) {
      entry.state = "defended";
      this.stats.defended += 1;
      gain = Math.round((storm ? 250 : 400) * this.mult);
      this.raw += gain;
      this.combo += 1;
      this.bestCombo = Math.max(this.bestCombo, this.combo);
      this.energy = Math.min(this.params.energyCap, this.energy + (storm ? 1 : 2));
    } else {
      entry.state = "breached";
      this.stats.breached += 1;
      this.combo = 0;
      hit = (already ? BASE.reHit : storm ? BASE.stormHit : BASE.hit) * this.params.hit;
      this.budget -= hit;
      if (already) this.open.get(inc.id).summary = res.summary;
      else this.open.set(inc.id, { since: this.tick, summary: res.summary, hinted: false });
    }
    if (inc.fault && this.graph.nodes.some((n) => n.id === inc.fault.node)) {
      this.liveFaults.set(inc.id, { node: inc.fault.node, patch: inc.fault.patch, until: res.passed ? this.tick + 14 : Infinity });
      events.push({ t: "fault", nodeId: inc.fault.node, on: true, patch: inc.fault.patch });
    }
    this.incidentLog.push({ tick: this.tick, id: inc.id, kind: res.passed ? "defended" : "breached", phase: entry.phase });
    events.push({
      t: "incident", key: entry.key, id: inc.id, name: inc.name, mono: inc.mono, phase: entry.phase, strike: inc.strike,
      passed: res.passed, summary: res.summary, traces: res.traces, hit: Math.round(hit * 10) / 10, gain, combo: this.combo, mult: this.mult,
    });
  }

  finish(outcome, events) {
    const real = this.hand.filter((h) => h.card.kind !== "decoy");
    const architect = real.every((h) => h.state === "installed");
    const breaches = this.stats.breached;
    let bonus = 0;
    if (outcome === "survived") {
      bonus += Math.round(this.budget * 15);
      if (architect) bonus += 600;
      if (breaches === 0) bonus += 1000;
    }
    this.raw += bonus;
    const open = this.open.size;
    const rank = outcome !== "survived" ? "F" : breaches === 0 ? "S" : open === 0 && this.budget >= 75 ? "A" : open === 0 && this.budget >= 45 ? "B" : "C";
    const stars = { S: 3, A: 3, B: 2, C: 1, F: 0 }[rank];
    this.over = {
      outcome, rank, stars, score: this.score, scoreMult: this.params.scoreMult, modifiers: [...this.modifiers], budget: Math.round(this.budget * 10) / 10, architect, bonus,
      bestCombo: this.bestCombo, stats: { ...this.stats }, ticks: this.tick, seed: this.seed,
      incidents: this.def.incidents.map((inc) => {
        const entries = this.schedule.filter((e) => e.id === inc.id);
        const m = entries.find((e) => e.phase === "main");
        const s = entries.find((e) => e.phase === "storm");
        return {
          id: inc.id, name: inc.name, mono: inc.mono, why: inc.why,
          main: m.state, storm: s.state, mttr: m.mttr ?? s.mttr ?? null, stillOpen: this.open.has(inc.id),
          counters: inc.counters.map((set) => set.map((id) => this.def.cards.find((c) => c.id === id).name)),
        };
      }),
      deploys: this.deployLog.map((d) => ({ ...d, roast: d.decoy ? this.def.cards.find((c) => c.id === d.cardId).roast : null, rolledBackAfter: d.rolledBackAfter ?? null })),
      cards: this.hand.map((h) => ({ id: h.card.id, name: h.card.name, mono: h.card.mono, family: h.card.family, kind: h.card.kind, bonus: Boolean(h.card.bonus), installed: h.installedAt != null && !h.inherited, teach: h.card.teach })),
    };
    events.push({ t: "end", report: this.over });
    this.close();
  }

  close() {
    this.runtime?.closeAllSqlite();
  }

  /* ------------------------------------------------------------ views */

  /** Extent of the full reference layout, so the board never has to re-fit when a component is added. */
  bounds() {
    const nodes = [...this.level.solutionGraph.nodes, ...this.graph.nodes];
    return { nodes: nodes.map((n) => ({ x: n.x, y: n.y })) };
  }

  graphView() {
    return {
      rev: this.graphRev,
      nodes: this.graph.nodes.map((n) => ({ id: n.id, type: n.type, label: n.label, x: n.x, y: n.y })),
      edges: this.graph.edges.map((e) => ({ id: e.id, from: e.from, to: e.to, label: e.label || "" })),
    };
  }

  nodeDigest() {
    const out = {};
    const live = this.over ? null : this.runtime;
    for (const n of this.graph.nodes) {
      const d = { fault: live ? live.getFault(n.id) : NO_FAULT, stat: "", tag: "" };
      if (!live) {
        out[n.id] = d;
        continue;
      }
      if (live.sqliteNodes.has(n.id)) {
        const tables = live.sqliteNodes.get(n.id).introspect(0);
        const rows = tables.reduce((a, t) => a + t.rowCount, 0);
        const top = [...tables].sort((a, b) => b.rowCount - a.rowCount)[0];
        d.rows = rows;
        d.stat = top ? `${top.name} · ${top.rowCount} row${top.rowCount === 1 ? "" : "s"}` : "empty";
      } else if (live.queueNodes.has(n.id)) {
        const q = live.queueNodes.get(n.id).snapshot();
        d.depth = q.depth;
        d.stat = `depth ${q.depth}${q.dlqCount ? ` · DLQ ${q.dlqCount}` : ""} · done ${q.counts.DONE}`;
      } else if (live.cacheNodes.has(n.id)) {
        const c = live.cacheNodes.get(n.id);
        const total = c.stats.hits + c.stats.misses;
        const parts = [];
        if (c.kv.size) parts.push(`${c.kv.size} keys`);
        if (total) parts.push(`${Math.round((c.stats.hits / total) * 100)}% hit`);
        if (c.buckets.size) parts.push(`${c.buckets.size} buckets`);
        if (c.streams.size) parts.push(`${c.streams.size} streams`);
        d.stat = parts.join(" · ") || "idle";
      } else if (live.storageNodes.has(n.id)) {
        const s = live.storageNodes.get(n.id);
        d.stat = `${s.blobs.size} blobs${s.stats.dedupHits ? ` · ${s.stats.dedupHits} dedup` : ""}`;
      } else if (live.workerNodes.has(n.id)) {
        const w = live.workerNodes.get(n.id);
        d.stat = w.docs.size ? `${w.docs.size} docs indexed` : w.externalCalls.length ? `${w.externalCalls.length} ext calls` : `${w.processedCount} done`;
      }
      out[n.id] = d;
    }
    for (const h of this.activeDecoys()) if (out[h.nodeId]) out[h.nodeId].tag = [out[h.nodeId].tag, h.card.effect?.tag].filter(Boolean).join(" · ");
    return out;
  }

  /** Deep look at one live component for the inspector popover. */
  inspect(nodeId) {
    const node = this.graph.nodes.find((n) => n.id === nodeId);
    if (!node) return { ok: false, error: "Node not found" };
    const out = { ok: true, id: node.id, type: node.type, label: node.label, note: node.note || "", config: {}, patches: [] };
    for (const [k, v] of Object.entries(node.config || {})) {
      if (k === "schemaSql" || k === "seedSql" || k === "seedDocs") continue;
      out.config[k] = v;
    }
    out.patches = this.hand.filter((h) => h.state === "installed" && h.card.kind !== "decoy" && this.affected(h).includes(nodeId)).map((h) => h.card.name);
    out.badDeploys = this.activeDecoys().filter((h) => h.nodeId === nodeId).map((h) => ({ id: h.card.id, name: h.card.name, side: this.sideEffect(h) }));
    if (this.over) return out;
    const live = this.runtime;
    out.fault = live.getFault(nodeId);
    const db = live.sqliteNodes.get(nodeId);
    if (db) {
      out.tables = db.introspect(0).map((t) => {
        let rows = [];
        try {
          rows = db.db.prepare(`SELECT * FROM "${t.name.replace(/"/g, '""')}" ORDER BY rowid DESC LIMIT 6`).all();
        } catch {
          rows = db.introspect(6).find((x) => x.name === t.name)?.rows || [];
        }
        return { name: t.name, rowCount: t.rowCount, columns: t.columns.map((c) => c.name), rows };
      });
      out.sql = db.sqlHistory.filter((s) => s.kind === "WRITE" || s.kind === "READ" || s.kind === "FENCE").slice(-6).map((s) => ({ sql: s.sql, status: s.status }));
    }
    const ops = (rt) => rt.ops.slice(-8).map((o) => `${o.op} ${o.detail}`);
    if (live.queueNodes.has(nodeId)) {
      const q = live.queueNodes.get(nodeId);
      const snap = q.snapshot();
      out.queue = { mode: snap.mode, counts: snap.counts, dlq: snap.dlqCount, items: snap.items.slice(-8) };
      out.ops = ops(q);
    } else if (live.cacheNodes.has(nodeId)) {
      const c = live.cacheNodes.get(nodeId);
      const snap = c.snapshot();
      out.cache = { mode: snap.mode, stats: snap.stats, keys: snap.keys.slice(-8), buckets: snap.buckets.slice(-6), streams: snap.streams };
      out.ops = ops(c);
    } else if (live.storageNodes.has(nodeId)) {
      const s = live.storageNodes.get(nodeId);
      const snap = s.snapshot();
      out.storage = { stats: snap.stats, blobs: snap.blobs.slice(-6).map((b) => ({ key: b.key, bytes: b.bytes, refs: b.refs })) };
      out.ops = ops(s);
    } else if (live.workerNodes.has(nodeId)) {
      const w = live.workerNodes.get(nodeId);
      out.worker = { processed: w.processedCount, docs: w.docs.size, externalCalls: w.externalCalls.length };
      out.ops = ops(w);
    }
    return out;
  }

  view() {
    const p = this.params;
    return {
      sid: this.id,
      levelId: this.level.id,
      code: this.level.code,
      title: this.level.title,
      codename: this.def.codename,
      difficulty: p.difficulty,
      perks: this.perks,
      modifiers: this.modifiers,
      scoreMult: p.scoreMult,
      noHints: p.noHints,
      healBetween: p.healBetween,
      seed: this.seed,
      tick: this.tick,
      total: this.total,
      stormAt: this.stormAt,
      phase: this.over ? "over" : this.tick >= this.stormAt ? "storm" : "main",
      budget: Math.max(0, Math.round(this.budget * 10) / 10),
      energy: Math.round(this.energy * 100) / 100,
      energyCap: p.energyCap,
      income: Math.round(this.incomePerTick() * TICKS_PER_SEC * 100) / 100,
      drag: Math.round(this.drag() * 100) / 100,
      bad: this.activeDecoys().map((h) => ({ id: h.card.id, name: h.card.name, mono: h.card.mono, nodeId: h.nodeId, node: this.nodeLabel(h.nodeId), side: this.sideEffect(h), state: h.state, since: h.installedAt })),
      health: Math.round(this.health * 100) / 100,
      burn: Math.round(this.open.size * BASE.burn * p.burn * TICKS_PER_SEC * 100) / 100,
      hintCost: p.freeHints ? 0 : 120,
      score: this.score,
      combo: this.combo,
      mult: this.mult,
      assist: p.assist,
      freeHints: p.freeHints,
      graphRev: this.graphRev,
      hand: this.hand.map((h) => {
        const c = h.card;
        const revealDecoy = c.kind === "decoy" && h.installedAt != null;
        return {
          id: c.id, name: c.name, mono: c.mono, family: c.family, cost: this.costOf(c), blurb: c.blurb,
          kind: c.kind === "decoy" ? (revealDecoy ? "decoy" : "pattern") : c.kind,
          state: h.state, until: h.until, startedAt: h.startedAt, nodeId: h.nodeId, nodeIds: this.affected(h), hinted: h.hinted,
          targets: p.assist ? this.assistTargets(c) : null,
          teach: h.installedAt != null ? c.teach : null,
        };
      }),
      timeline: this.schedule.map((e) => {
        const inc = this.incident(e.id);
        const visible = e.state !== "pending" || e.at - this.tick <= p.lead;
        if (!visible) return { key: e.key, at: e.at, phase: e.phase, state: e.state, hidden: true };
        return { key: e.key, at: e.at, phase: e.phase, state: e.state, id: inc.id, name: inc.name, mono: inc.mono, strike: inc.strike, intel: p.terse ? inc.terse : inc.intel, mttr: e.mttr ?? null };
      }),
      open: [...this.open.entries()].map(([id, o]) => {
        const inc = this.incident(id);
        return { id, name: inc.name, mono: inc.mono, strike: inc.strike, since: o.since, summary: o.summary, hinted: o.hinted, why: o.hinted ? inc.why : null };
      }),
      nodes: this.nodeDigest(),
      stats: { ...this.stats },
      over: this.over,
    };
  }
}

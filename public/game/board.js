/**
 * The board: the live architecture as a circuit. Components are DOM chips (crisp text, real hit
 * targets for dropping patches); wires, packets, shockwaves and sparks are drawn on one canvas.
 * Every packet that moves here is a hop from a real trace returned by the engine.
 */
export const NODE_W = 172;
export const NODE_H = 60;

const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const ICONS = {
  client: svg('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
  gateway: svg('<path d="M12 2 21 7v10l-9 5-9-5V7z"/><path d="M8 12h8M13 9l3 3-3 3"/>'),
  service: svg('<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M9 9l-2 3 2 3M15 9l2 3-2 3"/>'),
  database: svg('<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>'),
  authz: svg('<path d="M12 2 20 5v6c0 5-3.4 9.3-8 11-4.6-1.7-8-6-8-11V5z"/><circle cx="12" cy="10" r="2"/><path d="M12 12v4"/>'),
  cache: svg('<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>'),
  queue: svg('<rect x="2" y="8" width="5" height="8" rx="1"/><rect x="9.5" y="8" width="5" height="8" rx="1"/><rect x="17" y="8" width="5" height="8" rx="1"/>'),
  storage: svg('<path d="M4 7l2 13h12l2-13"/><ellipse cx="12" cy="7" rx="8" ry="3"/>'),
  worker: svg('<circle cx="12" cy="12" r="3.2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/>'),
};

const COLORS = { ok: "#5be0ff", cached: "#57f2a0", warn: "#ffb84d", error: "#ff4f6e", dropped: "#ff4f6e", shed: "#ffb84d", fail: "#ff4f6e", hostile: "#ff5ad9", green: "#57f2a0", white: "#ffffff", slow: "#ffb84d", retry: "#ff9d5c", dupe: "#ff4f6e" };
/** A hop through a slow component crawls: this is what +280 ms looks like. */
const crawl = (ms) => (ms >= 60 ? Math.min(4.5, 1 + ms / 90) : 1);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function bez(p, t) {
  const u = 1 - t;
  return {
    x: u * u * u * p[0].x + 3 * u * u * t * p[1].x + 3 * u * t * t * p[2].x + t * t * t * p[3].x,
    y: u * u * u * p[0].y + 3 * u * u * t * p[1].y + 3 * u * t * t * p[2].y + t * t * t * p[3].y,
  };
}

export class Board {
  constructor({ wrap, board, canvas, nodesEl, fxEl, onHop = null }) {
    this.wrap = wrap;
    this.el = board;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.nodesEl = nodesEl;
    this.fxEl = fxEl;
    this.onHop = onHop;
    this.bounds = { minX: 0, minY: 0, maxX: 900, maxY: 400 };
    this.graph = { nodes: [], edges: [] };
    this.nodeEls = new Map();
    this.pos = new Map(); // id -> {x, y} in board px
    this.edgeMeta = new Map(); // "from>to" -> { born, heat, color }
    this.packets = [];
    this.rings = [];
    this.sparks = [];
    this.bolts = [];
    this.speed = 1;
    this.W = 0;
    this.H = 0;
    this.last = performance.now();
    this.dash = 0;
    this.running = false;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(wrap);
    this.frame = this.frame.bind(this);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    requestAnimationFrame(this.frame);
  }

  stop() {
    this.running = false;
  }

  clearFx() {
    this.packets = [];
    this.rings = [];
    this.sparks = [];
    this.bolts = [];
    this.fxEl.innerHTML = "";
  }

  /* ───────── layout ───────── */

  setBounds(graphLike) {
    const xs = graphLike.nodes.map((n) => n.x);
    const ys = graphLike.nodes.map((n) => n.y);
    this.bounds = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
  }

  resize() {
    const r = this.wrap.getBoundingClientRect();
    if (!r.width || !r.height) return;
    this.W = r.width;
    this.H = r.height;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(this.W * dpr);
    this.canvas.height = Math.round(this.H * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.layout();
  }

  layout() {
    const b = this.bounds;
    const padX = 26;
    const padTop = 30;
    const padBottom = 52;
    const availW = Math.max(40, this.W - NODE_W - padX * 2);
    const availH = Math.max(40, this.H - NODE_H - padTop - padBottom);
    const bw = Math.max(1, b.maxX - b.minX);
    const bh = Math.max(1, b.maxY - b.minY);
    const s = Math.min(1.45, availW / bw, b.maxY === b.minY ? 9 : availH / bh);
    const ox = padX + NODE_W / 2 + (availW - bw * s) / 2;
    const oy = padTop + NODE_H / 2 + (availH - (b.maxY - b.minY) * s) / 2;
    for (const n of this.graph.nodes) {
      const p = { x: ox + (n.x - b.minX) * s, y: oy + (n.y - b.minY) * s };
      this.pos.set(n.id, p);
      const el = this.nodeEls.get(n.id);
      if (el) {
        el.style.left = `${p.x}px`;
        el.style.top = `${p.y}px`;
      }
    }
  }

  setGraph(graph, { announce = false } = {}) {
    const prevIds = new Set(this.graph.nodes.map((n) => n.id));
    this.graph = graph;
    const ids = new Set(graph.nodes.map((n) => n.id));
    for (const [id, el] of this.nodeEls) {
      if (!ids.has(id)) {
        el.remove();
        this.nodeEls.delete(id);
        this.pos.delete(id);
      }
    }
    const added = [];
    for (const n of graph.nodes) {
      let el = this.nodeEls.get(n.id);
      if (!el) {
        el = document.createElement("div");
        el.className = `node t-${n.type}`;
        el.dataset.id = n.id;
        el.innerHTML = `<div class="node-ring"></div><div class="node-flag"></div><div class="node-deploy"></div><div class="node-icon">${ICONS[n.type] || ICONS.service}</div><div class="node-body"><div class="node-label"></div><div class="node-stat">&nbsp;</div></div><div class="node-pips"></div>`;
        this.nodesEl.appendChild(el);
        this.nodeEls.set(n.id, el);
        if (announce && !prevIds.has(n.id)) {
          el.classList.add("is-new");
          added.push(n.id);
          setTimeout(() => el.classList.remove("is-new"), 800);
        }
      }
      el.querySelector(".node-label").textContent = n.label;
      el.title = n.label;
    }
    const keys = new Set();
    const now = performance.now();
    for (const e of graph.edges) {
      const k = `${e.from}>${e.to}`;
      keys.add(k);
      if (!this.edgeMeta.has(k)) this.edgeMeta.set(k, { born: announce ? now : 0, heat: 0, color: COLORS.ok });
    }
    for (const k of [...this.edgeMeta.keys()]) if (!keys.has(k)) this.edgeMeta.delete(k);
    this.layout();
    return added;
  }

  center(id) {
    return this.pos.get(id) || null;
  }

  /** Bezier between two components, leaving and entering through the facing sides. */
  path(fromId, toId) {
    const a = this.pos.get(fromId);
    const b = this.pos.get(toId);
    if (!a || !b) return null;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (Math.abs(dx) >= NODE_W * 0.7) {
      const sx = Math.sign(dx);
      const p0 = { x: a.x + (sx * NODE_W) / 2, y: a.y };
      const p3 = { x: b.x - (sx * NODE_W) / 2, y: b.y };
      const c = Math.max(26, Math.abs(p3.x - p0.x) * 0.5);
      return [p0, { x: p0.x + sx * c, y: p0.y }, { x: p3.x - sx * c, y: p3.y }, p3];
    }
    const sy = Math.sign(dy) || 1;
    const p0 = { x: a.x, y: a.y + (sy * NODE_H) / 2 };
    const p3 = { x: b.x, y: b.y - (sy * NODE_H) / 2 };
    const c = Math.max(18, Math.abs(p3.y - p0.y) * 0.5);
    return [p0, { x: p0.x, y: p0.y + sy * c }, { x: p3.x, y: p3.y - sy * c }, p3];
  }

  nodeAtPoint(clientX, clientY) {
    const el = document.elementFromPoint(clientX, clientY);
    return el?.closest?.(".node")?.dataset.id || null;
  }

  /* ───────── component state ───────── */

  updateNodes(digest, hand, tick) {
    const pipsByNode = new Map();
    const deployByNode = new Map();
    for (const h of hand) {
      if (!h.nodeId) continue;
      // A fleet patch (both gateways, queue + workers…) shows on every component it reconfigures.
      const nodes = h.nodeIds?.length ? h.nodeIds : [h.nodeId];
      for (const nodeId of nodes) {
        if (h.state === "installed" || h.state === "reverting") {
          if (!pipsByNode.has(nodeId)) pipsByNode.set(nodeId, []);
          pipsByNode.get(nodeId).push(h);
        } else if (h.state === "deploying") deployByNode.set(nodeId, h);
      }
    }
    for (const [id, el] of this.nodeEls) {
      const d = digest?.[id];
      if (d) {
        const stat = el.querySelector(".node-stat");
        if (stat.textContent !== (d.stat || " ")) stat.textContent = d.stat || " ";
        const crashed = Boolean(d.fault?.crashed);
        const slow = !crashed && Number(d.fault?.latencyMs) > 0;
        el.classList.toggle("is-crashed", crashed);
        el.classList.toggle("is-slow", slow);
        el.classList.toggle("is-tagged", !crashed && !slow && Boolean(d.tag));
        const flag = crashed ? (d.tag ? `DOWN · ${d.tag}` : "DOWN") : [d.tag, slow ? `+${d.fault.latencyMs}ms` : ""].filter(Boolean).join(" ");
        const flagEl = el.querySelector(".node-flag");
        if (flagEl.textContent !== flag) flagEl.textContent = flag;
      }
      const pips = pipsByNode.get(id) || [];
      const key = pips.map((p) => `${p.id}:${p.state}`).join(",");
      if (el.dataset.pips !== key) {
        el.dataset.pips = key;
        el.querySelector(".node-pips").innerHTML = pips
          .map((p) =>
            p.kind === "decoy"
              ? `<button class="npip is-decoy${p.state === "reverting" ? " is-reverting" : ""}" data-rollback="${esc(p.id)}" title="${esc(p.name)} — bad deploy. Click to roll back."><s>${esc(p.mono)}</s> ${p.state === "reverting" ? "↩…" : "↩"}</button>`
              : `<span class="npip" style="--fam:var(--f-${p.family})" title="${esc(p.name)}">${esc(p.mono)}</span>`
          )
          .join("");
      }
      const dep = deployByNode.get(id);
      el.classList.toggle("is-deploying", Boolean(dep));
      if (dep) {
        el.classList.toggle("is-fleet", (dep.nodeIds?.length || 1) > 1);
        const p = Math.min(1, Math.max(0.04, (tick - dep.startedAt) / Math.max(1, dep.until - dep.startedAt)));
        el.querySelector(".node-ring").style.setProperty("--p", p.toFixed(3));
        el.querySelector(".node-deploy").textContent = `ROLLING OUT ${dep.mono}`;
      }
    }
  }

  setAiming(on, validTargets = null) {
    this.el.classList.toggle("is-aiming", on);
    for (const [id, el] of this.nodeEls) {
      el.classList.toggle("can-drop", Boolean(on && validTargets && validTargets.includes(id)));
      if (!on) el.classList.remove("drop-hover");
    }
  }

  setDropHover(id) {
    for (const [nid, el] of this.nodeEls) el.classList.toggle("drop-hover", nid === id);
  }

  pulseClass(id, cls, ms = 700) {
    const el = this.nodeEls.get(id);
    if (!el) return;
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
    setTimeout(() => el.classList.remove(cls), ms);
  }

  /* ───────── fx ───────── */

  shake(big = false) {
    const cls = big ? "shake-l" : "shake-s";
    this.el.classList.remove("shake-s", "shake-l");
    void this.el.offsetWidth;
    this.el.classList.add(cls);
    setTimeout(() => this.el.classList.remove(cls), 520);
  }

  floater(id, text, cls = "info", { big = false, dy = 0 } = {}) {
    const p = typeof id === "string" ? this.pos.get(id) : id;
    if (!p) return;
    const el = document.createElement("div");
    el.className = `floater ${cls}${big ? " big" : ""}`;
    el.textContent = text;
    const x = Math.min(this.W - 90, Math.max(90, p.x));
    const y = Math.min(this.H - 40, Math.max(big ? 70 : 34, p.y + dy));
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    this.fxEl.appendChild(el);
    setTimeout(() => el.remove(), big ? 2000 : 1600);
  }

  ring(id, color = COLORS.ok, { r = 54, width = 2, life = 0.5, r0 = 8 } = {}) {
    const p = this.pos.get(id);
    if (p) this.rings.push({ x: p.x, y: p.y, r0, r, width, life, age: 0, color });
  }

  burst(id, color = COLORS.ok, n = 14, power = 150) {
    const p = this.pos.get(id);
    if (!p) return;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = power * (0.35 + Math.random() * 0.75);
      this.sparks.push({ x: p.x, y: p.y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 0.45 + Math.random() * 0.4, age: 0, color, size: 1.5 + Math.random() * 2 });
    }
  }

  bolt(id) {
    const p = this.pos.get(id);
    if (!p) return;
    const pts = [{ x: p.x + (Math.random() - 0.5) * 160, y: -10 }];
    const steps = 7;
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      pts.push({ x: pts[0].x + (p.x - pts[0].x) * t + (Math.random() - 0.5) * 46, y: -10 + (p.y + 10) * t });
    }
    pts.push({ x: p.x, y: p.y });
    this.bolts.push({ pts, age: 0, life: 0.34 });
  }

  shield(id) {
    this.ring(id, COLORS.green, { r: 120, width: 5, life: 0.7, r0: 40 });
    this.ring(id, COLORS.green, { r: 78, width: 2, life: 0.5, r0: 30 });
    this.burst(id, COLORS.green, 22, 220);
    this.pulseClass(id, "flash-ok", 720);
  }

  explode(id) {
    this.ring(id, COLORS.error, { r: 170, width: 6, life: 0.8, r0: 20 });
    this.ring(id, COLORS.hostile, { r: 110, width: 3, life: 0.6, r0: 10 });
    this.burst(id, COLORS.error, 34, 320);
    this.burst(id, COLORS.hostile, 14, 200);
    this.pulseClass(id, "is-struck", 620);
    this.shake(true);
  }

  /**
   * Animate one real trace hop by hop.
   * opts: { hostile, kind: ok|shed|fail, delay (s), onDone }
   */
  spawnTrace(trace, { hostile = false, kind = "ok", delay = 0, onDone = null } = {}) {
    const hops = (trace.hops || []).filter((h) => this.pos.has(h.t) && (!h.f || this.pos.has(h.f)));
    if (!hops.length) return;
    this.packets.push({ hops, i: 0, t: 0, hostile, kind, delay, onDone, trace });
  }

  arrive(pkt, hop, last) {
    const color = pkt.hostile ? (hop.st === "ok" ? COLORS.hostile : COLORS[hop.st] || COLORS.hostile) : COLORS[hop.st] || COLORS.ok;
    this.ring(hop.t, color, { r: pkt.hostile ? 46 : 30, width: pkt.hostile ? 2.5 : 1.5, life: 0.38 });
    const key = hop.f && hop.f !== hop.t ? `${hop.f}>${hop.t}` : null;
    const meta = key && (this.edgeMeta.get(key) || this.edgeMeta.get(`${hop.t}>${hop.f}`));
    if (meta) {
      meta.heat = 1;
      meta.color = color;
    }
    if (pkt.hostile) {
      if (hop.st !== "ok" && hop.a) this.floater(hop.t, hop.a.replace(/_/g, " ").slice(0, 30), hop.st === "error" || hop.st === "dropped" ? "bad" : hop.st === "cached" ? "ok" : "warn", { dy: -30 });
    } else if (last) {
      if (pkt.kind === "fail") {
        this.floater(hop.t, `${pkt.trace.s}${pkt.trace.v?.[0] ? " " + pkt.trace.v[0].replace(/_/g, " ").slice(0, 22) : ""}`, "bad", { dy: -30 });
        this.burst(hop.t, COLORS.error, 8, 120);
      } else if (pkt.kind === "dupe") {
        this.floater(hop.t, "DUPLICATE WRITE", "bad", { dy: -30 });
        this.burst(hop.t, COLORS.error, 6, 100);
      } else if (pkt.kind === "shed") {
        this.floater(hop.t, "429", "warn", { dy: -30 });
      } else if (pkt.kind === "slow" && (this.slowSeen = (this.slowSeen || 0) + 1) % 3 === 1) {
        this.floater(hop.t, `${pkt.trace.ms} ms`, "warn", { dy: -30 });
      }
    }
    this.onHop?.(pkt, hop, last);
  }

  frame(now) {
    if (!this.running) return;
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.update(dt);
    this.draw(now);
    requestAnimationFrame(this.frame);
  }

  update(dt) {
    const sp = Math.max(1, this.speed);
    for (const pkt of this.packets) {
      if (pkt.delay > 0) {
        pkt.delay -= dt * sp;
        continue;
      }
      const hop = pkt.hops[pkt.i];
      const travels = hop.f && hop.f !== hop.t;
      const dur = ((travels ? (pkt.hostile ? 0.3 : 0.24) : 0.07) * (pkt.hostile ? 1 : crawl(hop.ms))) / sp;
      pkt.t += dt / dur;
      if (pkt.t >= 1) {
        const last = pkt.i === pkt.hops.length - 1;
        this.arrive(pkt, hop, last);
        pkt.i += 1;
        pkt.t = 0;
        if (last) {
          pkt.done = true;
          pkt.onDone?.();
        }
      }
    }
    this.packets = this.packets.filter((p) => !p.done);
    for (const r of this.rings) r.age += dt;
    this.rings = this.rings.filter((r) => r.age < r.life);
    for (const s of this.sparks) {
      s.age += dt;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.vx *= 0.94;
      s.vy = s.vy * 0.94 + 260 * dt;
    }
    this.sparks = this.sparks.filter((s) => s.age < s.life);
    for (const b of this.bolts) b.age += dt;
    this.bolts = this.bolts.filter((b) => b.age < b.life);
    for (const m of this.edgeMeta.values()) m.heat = Math.max(0, m.heat - dt * 1.6);
    this.dash = (this.dash + dt * 26 * sp) % 1000;
  }

  draw(now) {
    const c = this.ctx;
    c.clearRect(0, 0, this.W, this.H);
    c.lineCap = "round";

    // wires
    for (const e of this.graph.edges) {
      const p = this.path(e.from, e.to);
      if (!p) continue;
      const meta = this.edgeMeta.get(`${e.from}>${e.to}`);
      const grow = meta?.born ? Math.min(1, (now - meta.born) / 700) : 1;
      const trace = () => {
        c.beginPath();
        c.moveTo(p[0].x, p[0].y);
        c.bezierCurveTo(p[1].x, p[1].y, p[2].x, p[2].y, p[3].x, p[3].y);
      };
      if (grow < 1) {
        const len = Math.hypot(p[3].x - p[0].x, p[3].y - p[0].y) * 1.3;
        c.setLineDash([len * grow, len * 2]);
        c.strokeStyle = COLORS.green;
        c.lineWidth = 3;
        c.shadowColor = COLORS.green;
        c.shadowBlur = 16;
        trace();
        c.stroke();
        c.shadowBlur = 0;
        c.setLineDash([]);
        continue;
      }
      c.strokeStyle = "rgba(88,106,150,0.42)";
      c.lineWidth = 2;
      trace();
      c.stroke();
      c.setLineDash([3, 13]);
      c.lineDashOffset = -this.dash;
      c.strokeStyle = "rgba(140,170,230,0.32)";
      c.lineWidth = 2;
      trace();
      c.stroke();
      c.setLineDash([]);
      if (meta?.heat > 0.02) {
        c.globalAlpha = Math.min(1, meta.heat) * 0.85;
        c.strokeStyle = meta.color;
        c.lineWidth = 2.5;
        c.shadowColor = meta.color;
        c.shadowBlur = 12;
        trace();
        c.stroke();
        c.shadowBlur = 0;
        c.globalAlpha = 1;
      }
      // arrow head
      const tip = p[3];
      const back = bez(p, 0.94);
      const ang = Math.atan2(tip.y - back.y, tip.x - back.x);
      c.fillStyle = meta?.heat > 0.1 ? meta.color : "rgba(120,140,190,0.7)";
      c.beginPath();
      c.moveTo(tip.x, tip.y);
      c.lineTo(tip.x - 8 * Math.cos(ang - 0.45), tip.y - 8 * Math.sin(ang - 0.45));
      c.lineTo(tip.x - 8 * Math.cos(ang + 0.45), tip.y - 8 * Math.sin(ang + 0.45));
      c.closePath();
      c.fill();
    }

    // packets
    for (const pkt of this.packets) {
      if (pkt.delay > 0) continue;
      const hop = pkt.hops[pkt.i];
      if (!hop) continue;
      const travels = hop.f && hop.f !== hop.t;
      const tinted = pkt.kind === "fail" || pkt.kind === "shed" || pkt.kind === "retry" || pkt.kind === "dupe" || (pkt.kind === "slow" && hop.ms >= 60);
      const color = pkt.hostile ? COLORS.hostile : tinted ? COLORS[pkt.kind] : COLORS[hop.st] || COLORS.ok;
      if (!travels) {
        const p = this.pos.get(hop.t);
        c.globalAlpha = 1 - pkt.t;
        c.strokeStyle = color;
        c.lineWidth = 2;
        c.beginPath();
        c.arc(p.x, p.y, 10 + pkt.t * 22, 0, Math.PI * 2);
        c.stroke();
        c.globalAlpha = 1;
        continue;
      }
      const path = this.path(hop.f, hop.t);
      if (!path) continue;
      const size = pkt.hostile ? 6 : pkt.kind === "retry" || pkt.kind === "dupe" ? 3 : 4;
      const tail = pkt.hostile ? 9 : 6;
      for (let k = tail; k >= 0; k--) {
        const tt = pkt.t - k * 0.035;
        if (tt < 0) continue;
        const q = bez(path, tt);
        c.globalAlpha = k === 0 ? 1 : (1 - k / (tail + 1)) * 0.45;
        c.fillStyle = k === 0 ? "#fff" : color;
        if (k === 0) {
          c.shadowColor = color;
          c.shadowBlur = pkt.hostile ? 22 : 14;
        }
        c.beginPath();
        if (pkt.hostile && k === 0) {
          c.moveTo(q.x, q.y - size - 1);
          c.lineTo(q.x + size + 1, q.y);
          c.lineTo(q.x, q.y + size + 1);
          c.lineTo(q.x - size - 1, q.y);
          c.closePath();
          c.fillStyle = color;
        } else {
          c.arc(q.x, q.y, k === 0 ? size : size * (1 - k / (tail + 2)), 0, Math.PI * 2);
        }
        c.fill();
        c.shadowBlur = 0;
      }
      c.globalAlpha = 1;
    }

    // rings
    for (const r of this.rings) {
      const t = r.age / r.life;
      c.globalAlpha = (1 - t) * 0.9;
      c.strokeStyle = r.color;
      c.lineWidth = r.width * (1 - t * 0.6);
      c.beginPath();
      c.arc(r.x, r.y, r.r0 + (r.r - r.r0) * (1 - (1 - t) * (1 - t)), 0, Math.PI * 2);
      c.stroke();
    }
    // sparks
    for (const s of this.sparks) {
      c.globalAlpha = 1 - s.age / s.life;
      c.fillStyle = s.color;
      c.fillRect(s.x - s.size / 2, s.y - s.size / 2, s.size, s.size);
    }
    // bolts
    for (const b of this.bolts) {
      c.globalAlpha = 1 - b.age / b.life;
      c.strokeStyle = "#fff";
      c.shadowColor = COLORS.hostile;
      c.shadowBlur = 24;
      c.lineWidth = 3;
      c.beginPath();
      b.pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
      c.stroke();
      c.shadowBlur = 0;
    }
    c.globalAlpha = 1;
  }
}

/** Static architecture thumbnail (rotation map + briefing). */
export function thumbSvg(graph, { w = 300, h = 74 } = {}) {
  const xs = graph.nodes.map((n) => n.x);
  const ys = graph.nodes.map((n) => n.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const nw = Math.max(14, w * 0.085);
  const nh = Math.max(8, h * 0.13);
  const pad = 10;
  const sx = (w - nw - pad * 2) / Math.max(1, maxX - minX);
  const sy = maxY === minY ? 0 : (h - nh - pad * 2) / (maxY - minY);
  const at = (n) => ({ x: pad + nw / 2 + (n.x - minX) * sx, y: maxY === minY ? h / 2 : pad + nh / 2 + (n.y - minY) * sy });
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const tint = { client: "#c7d0e4", gateway: "#ffb84d", service: "#5be0ff", database: "#7fb2ff", authz: "#a992ff", cache: "#ff8a5b", queue: "#57f2a0", storage: "#e3c07a", worker: "#9ad0c2" };
  const lines = graph.edges
    .map((e) => {
      const a = byId.get(e.from) && at(byId.get(e.from));
      const b = byId.get(e.to) && at(byId.get(e.to));
      return a && b ? `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="#3a4666" stroke-width="1.2"/>` : "";
    })
    .join("");
  const rects = graph.nodes
    .map((n) => {
      const p = at(n);
      return `<rect x="${(p.x - nw / 2).toFixed(1)}" y="${(p.y - nh / 2).toFixed(1)}" width="${nw.toFixed(1)}" height="${nh.toFixed(1)}" rx="3" fill="${tint[n.type] || "#5be0ff"}" fill-opacity="0.22" stroke="${tint[n.type] || "#5be0ff"}" stroke-width="1.2"/>`;
    })
    .join("");
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" aria-hidden="true">${lines}${rects}</svg>`;
}

export { COLORS, esc };

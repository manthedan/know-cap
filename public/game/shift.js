/**
 * One on-call shift. The browser owns the clock (it asks the server for the next tick) and all
 * the theatre; the server owns every outcome. Nothing here decides whether an incident was
 * defended — it only shows what the real engine reported.
 */
import { Board, esc } from "./board.js";
import { sound } from "./audio.js";
import { post, get, sleep, $, fmt } from "./net.js";

const TICK_MS = 500;
const FAMILY_LABEL = { flow: "FLOW", safety: "SAFETY", resilience: "RESILIENCE", capacity: "CAPACITY" };
/** Cards still held: shipped and rolled-back ones live on the board and in the post-mortem instead. */
const inHand = (h) => h.state === "ready" || h.state === "deploying" || h.state === "cooldown";

export class Shift {
  constructor({ onEnd, onQuit, perkDefs = [], modifierDefs = [] }) {
    this.onEnd = onEnd;
    this.onQuit = onQuit;
    this.perkDefs = perkDefs;
    this.modifierDefs = modifierDefs;
    this.el = {
      code: $("#svc-code"), title: $("#svc-title"), host: $("#svc-host"), perks: $("#perk-strip"), clock: $("#clock"),
      budgetGauge: $("#gauge-budget"), budgetVal: $("#budget-val"), budgetFill: $("#budget-fill"), budgetGhost: $("#budget-ghost"), budgetBurn: $("#budget-burn"),
      energyGauge: $("#gauge-energy"), energyVal: $("#energy-val"), energyRate: $("#energy-rate"), energyPips: $("#energy-pips"),
      score: $("#score"), mult: $("#mult"),
      radarMarks: $("#radar-marks"), radarStorm: $("#radar-storm"), radarDone: $("#radar-done"), radarHead: $("#radar-head"),
      wrap: $("#board-wrap"), banner: $("#banner"), feed: $("#feed"), inspector: $("#inspector"), overlay: $("#overlay"),
      pagerNext: $("#pager-next"), pagerOpen: $("#pager-open"), hand: $("#hand"), toast: $("#toast"),
    };
    this.board = new Board({
      wrap: this.el.wrap, board: $("#board"), canvas: $("#board-canvas"), nodesEl: $("#board-nodes"), fxEl: $("#board-fx"),
      onHop: (pkt, hop, last) => {
        if (pkt.hostile) return;
        if (last) sound.blip(pkt.kind, pkt.hops.length);
      },
    });
    this.state = null;
    this.speed = 0;
    this.lastSpeed = 1;
    this.ended = true;
    this.holdUntil = 0;
    this.armed = null;
    this.drag = null;
    this.inspecting = null;
    this.shownScore = 0;
    this.cardEls = new Map();
    this.markEls = new Map();
    this.hints = new Map(); // incidentId -> hint result
    this.bind();
  }

  /* ───────────────────────── lifecycle ───────────────────────── */

  async start({ levelId, difficulty, perks = [], modifiers = [], budget = 100, seed = null, coach = false }) {
    const res = await post("/api/game/start", { levelId, difficulty, perks, modifiers, budget, seed });
    this.sid = res.state.sid;
    this.state = res.state;
    this.ended = false;
    this.speed = 0;
    this.lastSpeed = 1;
    this.armed = null;
    this.hints.clear();
    this.shownScore = 0;
    this.prevBudget = res.state.budget;
    this.prevMult = 1;
    this.seenKnown = new Set();
    this.stepping = false;

    this.el.code.textContent = res.state.code;
    this.el.title.textContent = res.state.title;
    this.el.host.textContent = `${res.state.codename} · ${res.state.difficulty.toUpperCase()}${res.state.scoreMult > 1 ? ` · ×${res.state.scoreMult.toFixed(2)}` : ""}`;
    const modChips = (res.state.modifiers || []).map((id) => {
      const m = this.modifierDefs.find((x) => x.id === id);
      return m ? `<span class="chip bad" title="${esc(m.name)} (×${m.mult.toFixed(2)}) — ${esc(m.blurb)}">${esc(m.mono)}</span>` : "";
    });
    const perkChips = (res.state.perks || []).map((id) => {
      const p = this.perkDefs.find((x) => x.id === id);
      return p ? `<span class="chip ${p.risk ? "bad" : "warn"}" title="${esc(p.name)} — ${esc(p.blurb)}">${esc(p.mono)}</span>` : "";
    });
    this.el.perks.innerHTML = [...modChips, ...perkChips].join("");
    this.el.energyPips.innerHTML = Array.from({ length: res.state.energyCap }, () => '<div class="pip-e"><i></i></div>').join("");
    this.el.hand.innerHTML = "";
    this.cardEls.clear();
    this.el.radarMarks.innerHTML = "";
    this.markEls.clear();
    this.el.feed.innerHTML = "";
    for (const b of res.state.bad || []) {
      this.feed("bad", `<b>INHERITED DEBT</b> ${esc(b.name)} is live on ${esc(b.node)} — ${esc(b.side)} Press <b>R</b> to roll back.`);
    }
    this.el.wrap.classList.remove("is-storm", "is-outage");
    this.el.clock.classList.remove("is-storm");
    this.closeInspector();

    this.board.clearFx();
    for (const el of this.board.nodeEls.values()) el.remove();
    this.board.nodeEls.clear();
    this.board.pos.clear();
    this.board.edgeMeta.clear();
    this.board.graph = { nodes: [], edges: [] };
    this.board.setBounds(res.bounds);
    this.board.resize();
    this.board.setGraph(res.graph);
    this.board.start();
    this.render();
    this.showReady(coach);
    this.loop();
    this.rafScore();
  }

  destroy() {
    this.ended = true;
    this.board.stop();
    this.board.clearFx();
    sound.stopBed();
    this.closeInspector();
    this.cancelAim();
    this.el.overlay.hidden = true;
  }

  async quit() {
    const sid = this.sid;
    this.destroy();
    try {
      await post("/api/game/quit", { sid });
    } catch {
      // shift already gone
    }
    this.onQuit?.();
  }

  setSpeed(s) {
    if (this.ended) return;
    if (s > 0) this.lastSpeed = s;
    const wasPaused = this.speed === 0;
    this.speed = s;
    this.board.speed = Math.max(1, s);
    document.querySelectorAll(".speed [data-speed]").forEach((b) => b.classList.toggle("is-on", Number(b.dataset.speed) === s));
    if (s > 0) {
      this.el.overlay.hidden = true;
      sound.unlock();
      sound.startBed();
    }
    if (s === 0 && !wasPaused && this.el.overlay.hidden) this.feed("warn", "<b>PAUSED</b> — read, think, deploy. Space resumes.");
  }

  togglePause() {
    if (!this.el.overlay.hidden && this.el.overlay.dataset.kind === "quit") return;
    this.setSpeed(this.speed === 0 ? this.lastSpeed : 0);
  }

  async loop() {
    const sid = this.sid;
    while (!this.ended && this.sid === sid) {
      const t0 = performance.now();
      if (this.speed > 0 && t0 >= this.holdUntil && !document.hidden) {
        try {
          this.stepping = true;
          const res = await post("/api/game/step", { sid, steps: 1 });
          if (this.ended || this.sid !== sid) return;
          this.apply(res.state, res.events);
        } catch (err) {
          if (this.ended || this.sid !== sid) return;
          if (err.status === 410) {
            this.toast("This shift expired on the server.", "bad");
            return this.quit();
          }
          await sleep(400);
        } finally {
          this.stepping = false;
        }
      }
      const wait = this.speed > 0 ? TICK_MS / this.speed - (performance.now() - t0) : 60;
      await sleep(Math.max(12, wait));
    }
  }

  apply(state, events = []) {
    if (!state || (this.state && state.tick < this.state.tick)) return;
    this.state = state;
    for (const e of events) this.onEvent(e);
    this.render();
  }

  /* ───────────────────────── events → theatre ───────────────────────── */

  onEvent(e) {
    const b = this.board;
    if (e.t === "traffic") {
      if (document.hidden) return;
      e.traces.forEach((tr, i) => b.spawnTrace(tr, { kind: tr.k, delay: i * 0.16 }));
    } else if (e.t === "graph") {
      const added = b.setGraph(e.graph, { announce: true });
      for (const id of added) {
        b.ring(id, "#57f2a0", { r: 110, width: 4, life: 0.8 });
        b.burst(id, "#57f2a0", 18, 200);
      }
    } else if (e.t === "deployed") {
      if (e.decoy) {
        sound.dud();
        b.shake(false);
        b.pulseClass(e.nodeId, "is-struck", 620);
        b.ring(e.nodeId, "#ffb84d", { r: 110, width: 4, life: 0.7 });
        b.floater(e.nodeId, "BAD DEPLOY", "warn", { big: true });
        this.feed("warn", `<b>${esc(e.name)}</b> is live — and it is a bad idea. ${esc(e.side)} <b>Roll it back</b> (R).`);
        this.toast(`<b>${esc(e.name)}:</b> ${esc(e.roast)}`);
      } else {
        sound.deployed();
        const nodes = e.nodeIds?.length ? e.nodeIds : [e.nodeId];
        for (const id of nodes) {
          b.pulseClass(id, "flash-ok", 720);
          b.ring(id, "#57f2a0", { r: 80, width: 3, life: 0.6 });
        }
        b.floater(e.nodeId, `${e.name.toUpperCase()} · LIVE`, "ok", { dy: -42 });
        this.feed("ok", `<b>${esc(e.name)}</b> is live${nodes.length > 1 ? ` on ${nodes.map((id) => esc(this.nodeLabel(id))).join(" + ")}` : ""}.`);
      }
    } else if (e.t === "log") {
      this.feed("debug", esc(e.line));
    } else if (e.t === "bill") {
      sound.poor();
      b.floater(e.nodeId, "−15% ⚡ UPKEEP", "warn", { dy: -42 });
      this.feed("warn", esc(e.text));
    } else if (e.t === "decoy") {
      if (e.phase === "down") {
        sound.wrong();
        b.pulseClass(e.nodeId, "is-struck", 620);
        b.burst(e.nodeId, "#ffb84d", 14, 180);
        b.floater(e.nodeId, "RESTARTING…", "bad", { dy: -42 });
        this.feed("warn", `<b>${esc(e.name)}</b>: ${esc(this.nodeLabel(e.nodeId))} is down for a rolling restart. Nobody asked for this.`);
      } else if (e.phase === "down_end") {
        b.floater(e.nodeId, "BACK UP", "info", { dy: -42 });
      } else if (e.phase === "cron") {
        sound.poor();
        b.ring(e.nodeId, "#ffb84d", { r: 90, width: 3, life: 0.7 });
        b.floater(e.nodeId, "03:00 CRON", "warn", { dy: -42 });
        this.feed("warn", `<b>03:00 CRON</b> full-table reconcile on ${esc(this.nodeLabel(e.nodeId))}. Rows fixed: 0.`);
      }
    } else if (e.t === "rolledback") {
      sound.rollback();
      b.ring(e.nodeId, "#5be0ff", { r: 120, width: 4, life: 0.7, r0: 40 });
      b.burst(e.nodeId, "#5be0ff", 18, 200);
      b.pulseClass(e.nodeId, "flash-ok", 720);
      b.floater(e.nodeId, "ROLLED BACK", "info", { big: true });
      this.feed("info", `<b>${esc(e.name)}</b> rolled back — side effect cleared. +50`);
    } else if (e.t === "mitigated") {
      sound.mitigated();
      b.shield(e.strike);
      b.floater(e.strike, "MITIGATED", "info", { big: true });
      this.feed("info", `<b>${esc(e.name)}</b> mitigated in ${(e.mttr / 2).toFixed(1)}s — ${esc(e.summary)}`);
      this.hints.delete(e.id);
      (e.traces || []).slice(-4).forEach((tr, i) => b.spawnTrace(tr, { hostile: true, delay: i * 0.12 }));
    } else if (e.t === "phase" && e.phase === "storm") {
      sound.storm();
      this.banner("CHAOS STORM", "ALL OF IT. AGAIN.", true);
      this.el.wrap.classList.add("is-storm");
      this.el.clock.classList.add("is-storm");
      this.feed("chaos", "<b>CHAOS STORM</b> — every incident strikes again. Whatever you fixed, holds.");
      this.hold(900);
    } else if (e.t === "incident") {
      this.onIncident(e);
    } else if (e.t === "fault") {
      if (!e.on) b.floater(e.nodeId, "RECOVERED", "info", { dy: -42 });
    } else if (e.t === "end") {
      this.finish(e.report);
    }
  }

  onIncident(e) {
    const b = this.board;
    const storm = e.phase === "storm";
    sound.page();
    if (!storm) this.banner(e.name, e.mono);
    b.bolt(e.strike);
    b.pulseClass(e.strike, "is-struck", 620);
    const traces = (e.traces || []).slice(storm ? -5 : -9);
    traces.forEach((tr, i) => b.spawnTrace(tr, { hostile: true, delay: 0.1 + i * (storm ? 0.06 : 0.11) }));
    const land = (storm ? 420 : 760) / Math.max(1, this.speed);
    this.hold(storm ? 560 : 1250);
    setTimeout(() => {
      if (this.ended && !this.state?.over) return;
      if (e.passed) {
        sound.defended(e.combo);
        b.shield(e.strike);
        b.floater(e.strike, `DEFENDED +${fmt(e.gain)}`, "ok", { big: true });
        this.feed("ok", `<b>${esc(e.name)}</b> defended — ${esc(e.summary)}`);
      } else {
        sound.breach();
        b.explode(e.strike);
        b.floater(e.strike, `BREACHED −${e.hit}%`, "bad", { big: true });
        this.feed("bad", `<b>${esc(e.name)}</b> breached — ${esc(e.summary)}`);
        this.el.budgetGauge.classList.remove("is-hit");
        void this.el.budgetGauge.offsetWidth;
        this.el.budgetGauge.classList.add("is-hit");
      }
    }, land);
  }

  finish(report) {
    this.ended = true;
    sound.stopBed();
    this.cancelAim();
    this.closeInspector();
    const won = report.outcome === "survived";
    setTimeout(() => (won ? sound.win() : sound.lose()), 500);
    if (!won) {
      this.board.shake(true);
      this.banner("PAGED OUT", "SEV-0", true);
    } else {
      this.banner("HANDOFF", "06:00", false);
    }
    setTimeout(() => {
      this.board.stop();
      this.onEnd?.(report, this.state);
    }, 1700);
  }

  hold(ms) {
    this.holdUntil = Math.max(this.holdUntil, performance.now() + ms / Math.max(1, this.speed * 0.75));
  }

  banner(title, mono, storm = false) {
    const el = this.el.banner;
    el.className = `banner show${storm ? " storm" : ""}`;
    el.innerHTML = `<div class="banner-in"><span class="banner-mono">${esc(mono)}</span><span class="banner-title">${esc(title)}</span></div>`;
    clearTimeout(this.bannerTimer);
    this.bannerTimer = setTimeout(() => (el.className = "banner"), 1750);
  }

  feed(cls, html) {
    const item = document.createElement("div");
    item.className = `feed-item ${cls}`;
    item.innerHTML = html;
    this.el.feed.prepend(item);
    setTimeout(() => item.classList.add("old"), 6500);
    setTimeout(() => item.remove(), 14000);
    while (this.el.feed.children.length > 4) this.el.feed.lastChild.remove();
  }

  toast(html, cls = "bad") {
    const el = this.el.toast;
    el.className = `toast ${cls}`;
    el.innerHTML = html;
    el.hidden = false;
    clearTimeout(this.toastTimer);
    el.style.animation = "none";
    void el.offsetWidth;
    el.style.animation = "";
    this.toastTimer = setTimeout(() => (el.hidden = true), 3400);
  }

  /* ───────────────────────── render ───────────────────────── */

  render() {
    const s = this.state;
    if (!s) return;
    const el = this.el;

    // budget
    el.budgetVal.textContent = `${s.budget.toFixed(1)}%`;
    el.budgetFill.style.width = `${s.budget}%`;
    el.budgetGhost.style.width = `${s.budget}%`;
    el.budgetGauge.classList.toggle("is-warn", s.budget < 60 && s.budget >= 30);
    el.budgetGauge.classList.toggle("is-crit", s.budget < 30);
    el.budgetGauge.classList.toggle("is-burning", s.burn > 0);
    el.budgetBurn.textContent = s.burn > 0 ? `▼ ${s.burn.toFixed(1)}%/s` : "";
    el.wrap.classList.toggle("is-outage", s.open.length > 0);

    // energy
    el.energyVal.textContent = `⚡ ${s.energy.toFixed(1)}`;
    el.energyRate.textContent = `+${s.income.toFixed(2)}/s${s.health < 0.9 ? " · degraded" : ""}${s.drag < 1 ? ` · cloud bill −${Math.round((1 - s.drag) * 100)}%` : ""}`;
    el.energyRate.style.color = s.health < 0.9 || s.drag < 1 ? "var(--red)" : "";
    const pips = el.energyPips.children;
    for (let i = 0; i < pips.length; i++) pips[i].firstChild.style.transform = `scaleX(${Math.min(1, Math.max(0, s.energy - i))})`;

    // score
    el.mult.textContent = `×${s.mult.toFixed(2)}`;
    el.mult.classList.toggle("is-hot", s.mult > 1);
    if (s.mult > this.prevMult) {
      el.mult.classList.remove("pop");
      void el.mult.offsetWidth;
      el.mult.classList.add("pop");
    }
    this.prevMult = s.mult;

    // clock: 02:47 → 06:00
    const mins = 167 + Math.round((s.tick / s.total) * 193);
    el.clock.textContent = `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;

    this.renderRadar(s);
    this.renderPager(s);
    this.renderHand(s);
    this.board.updateNodes(s.nodes, s.hand, s.tick);
    sound.tension = Math.min(1, s.open.length * 0.45 + s.bad.length * 0.2 + (s.phase === "storm" ? 0.35 : 0) + (s.budget < 30 ? 0.3 : 0));
  }

  rafScore() {
    const sid = this.sid;
    const tick = () => {
      if (this.sid !== sid) return;
      const target = this.state?.score ?? 0;
      if (this.shownScore !== target) {
        const d = target - this.shownScore;
        this.shownScore = Math.abs(d) < 3 ? target : this.shownScore + d * 0.18;
        this.el.score.textContent = fmt(this.shownScore);
      }
      if (!this.ended) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  renderRadar(s) {
    const el = this.el;
    const pct = (t) => `${Math.min(100, (t / s.total) * 100).toFixed(2)}%`;
    el.radarDone.style.width = pct(s.tick);
    el.radarHead.style.left = pct(s.tick);
    el.radarStorm.style.left = pct(s.stormAt - 3);
    for (const m of s.timeline) {
      let node = this.markEls.get(m.key);
      if (!node) {
        node = document.createElement("div");
        node.innerHTML = '<span class="mark-tag"></span><span class="mark-stem"></span><span class="mark-gem"></span>';
        node.style.left = pct(m.at);
        el.radarMarks.appendChild(node);
        this.markEls.set(m.key, node);
      }
      const eta = m.at - s.tick;
      const cls = ["mark", m.phase === "storm" ? "storm" : "main"];
      if (m.state === "pending") cls.push(m.hidden ? "hidden" : "known");
      else cls.push(m.state);
      if (m.state === "pending" && !m.hidden && eta <= 10) cls.push("imminent");
      node.className = cls.join(" ");
      const tag = node.firstChild;
      const label = m.hidden ? "?" : m.mono;
      if (tag.textContent !== label) tag.textContent = label;
      node.title = m.hidden ? "Unknown — not on the radar yet" : `${m.name} · ${m.state}`;
      if (!m.hidden && m.state === "pending" && !this.seenKnown.has(m.key)) {
        this.seenKnown.add(m.key);
        if (s.tick > 0 && m.phase === "main") {
          sound.radar();
          this.feed("warn", `<b>RADAR</b> ${esc(m.name)} inbound in ${Math.ceil(eta / 2)}s.`);
        }
      }
    }
  }

  renderPager(s) {
    const next = s.timeline.filter((m) => m.state === "pending" && !m.hidden).sort((a, b) => a.at - b.at).slice(0, s.open.length ? 1 : 2);
    this.el.pagerNext.innerHTML = next.length
      ? next.map((m) => {
          const eta = Math.max(0, m.at - s.tick);
          const frac = Math.max(0, Math.min(1, 1 - eta / 60));
          return `<div class="page${m.phase === "storm" ? " storm" : ""}${eta <= 10 ? " imminent" : ""}">
            <div class="page-top"><span class="page-mono">${esc(m.mono)}</span><span class="page-name">${esc(m.name)}</span><span class="page-eta">${(eta / 2).toFixed(0)}s</span></div>
            <p>${esc(m.intel)}</p><div class="page-bar" style="width:${(frac * 100).toFixed(1)}%"></div></div>`;
        }).join("")
      : `<div class="pager-empty">${s.phase === "over" ? "Shift over." : "Radar clear. Something is always coming."}</div>`;

    const key = s.open.map((o) => `${o.id}:${o.hinted}:${o.summary}`).join("|") + `|${this.hints.size}|` + s.bad.map((b) => `${b.id}:${b.state}`).join(",");
    if (key !== this.openKey) {
      this.openKey = key;
      const bad = s.bad.map((b) => `<div class="page bad" data-bad="${esc(b.id)}">
          <div class="page-top"><span class="page-mono">${esc(b.mono)}</span><span class="page-name">${esc(b.name)}</span><span class="page-eta">BAD DEPLOY</span></div>
          <p>${esc(b.side)}</p>
          <div class="page-actions">${b.state === "reverting"
            ? '<button class="btn" disabled><b>ROLLING BACK…</b></button>'
            : `<button class="btn btn-rollback" data-rollback="${esc(b.id)}"><b>↩ ROLL BACK</b><small>free · 1.5 s · press R</small></button>`}
          <button class="btn btn-ghost" data-locate="${esc(b.nodeId)}"><b>LOCATE</b></button></div></div>`).join("");
      this.el.pagerOpen.innerHTML = bad + (s.open.length
        ? s.open.map((o) => {
            const hint = this.hints.get(o.id);
            const why = hint
              ? `<div class="page-why">${esc(hint.why)}<br><b>Runbook:</b> deploy ${hint.cards.map((c) => `<b>${esc(c.name)}</b>`).join(" + ") || "— nothing left; wait for the rollout."}</div>`
              : "";
            return `<div class="page open" data-open="${esc(o.id)}">
              <div class="page-top"><span class="page-mono">${esc(o.mono)}</span><span class="page-name">${esc(o.name)}</span><span class="page-eta" data-mttr="${o.since}"></span></div>
              <p>${esc(o.summary)}</p>${why}
              <div class="page-actions">${hint ? "" : s.noHints ? '<span class="chip bad">NO RUNBOOKS</span>' : `<button class="btn" data-hint="${esc(o.id)}"><b>OPEN RUNBOOK</b><small>${s.hintCost ? `−${s.hintCost} score` : "free"}</small></button>`}
              <button class="btn btn-ghost" data-locate="${esc(o.strike)}"><b>LOCATE</b></button></div></div>`;
          }).join("")
        : bad ? "" : '<div class="pager-empty">No open incidents. Keep it that way.</div>');
    }
    this.el.pagerOpen.querySelectorAll("[data-mttr]").forEach((n) => (n.textContent = `${((s.tick - Number(n.dataset.mttr)) / 2).toFixed(0)}s`));
  }

  renderHand(s) {
    const visible = s.hand.filter(inHand);
    const ids = new Set(visible.map((h) => h.id));
    for (const [id, node] of this.cardEls) {
      if (!ids.has(id)) {
        node.remove();
        this.cardEls.delete(id);
        if (this.armed === id) this.cancelAim();
      }
    }
    visible.forEach((h, i) => {
      let node = this.cardEls.get(h.id);
      if (!node) {
        node = document.createElement("div");
        node.dataset.id = h.id;
        node.innerHTML = `<div class="card-top"><span class="card-mono">${esc(h.mono)}</span><span class="card-kind">${h.kind === "component" ? "+COMPONENT" : FAMILY_LABEL[h.family] || ""}</span><span class="card-cost">⚡${h.cost}</span></div>
          <div class="card-name">${esc(h.name)}</div><div class="card-blurb">${esc(h.blurb)}</div><span class="card-key"></span><div class="card-veil"></div>`;
        this.el.hand.appendChild(node);
        this.cardEls.set(h.id, node);
      }
      const cls = ["card", `f-${h.family}`];
      if (h.state === "ready" && s.energy < h.cost) cls.push("is-poor");
      if (h.state === "cooldown") cls.push("is-cooldown");
      if (h.state === "deploying") cls.push("is-deploying");
      if (h.hinted && h.state === "ready") cls.push("is-hinted");
      if (this.armed === h.id) cls.push("is-armed");
      if (this.drag?.id === h.id && this.drag.active) cls.push("is-dragging");
      node.className = cls.join(" ");
      node.querySelector(".card-key").textContent = i + 1;
      node.querySelector(".card-veil").textContent = h.state === "cooldown" ? "WRONG COMPONENT" : h.state === "deploying" ? "ROLLING OUT…" : "";
      node.dataset.index = i;
    });
  }

  /* ───────────────────────── overlays ───────────────────────── */

  showReady(coach) {
    const o = this.el.overlay;
    o.dataset.kind = "ready";
    o.hidden = false;
    const s = this.state;
    const n = s.timeline.filter((m) => m.phase === "main").length;
    o.innerHTML = `<div class="overlay-card">
      <h2>YOU HAVE THE PAGER</h2>
      <p><b>${esc(s.title)}</b> is live and taking real traffic. ${n} incidents are scheduled, then the storm. Your hand is below — read it now.</p>
      ${coach ? `<ol>
        <li>Watch the <b>radar</b>. It names the next incident before it lands.</li>
        <li><b>Drag a patch</b> from your hand onto the component where that pattern lives. Rollouts take a few seconds.</li>
        <li>Patched in time → <b>DEFENDED</b>. Too late → it stays open and <b>burns error budget</b> until you ship the fix.</li>
        <li>Not every card is a good idea. A bad deploy <b>really hurts production</b> — spot it and <b>roll it back</b>.</li>
      </ol>` : ""}
      <button class="btn btn-primary btn-xl" data-go>START SHIFT</button>
      <p style="margin-top:14px"><span class="kbd">Space</span> start / pause &nbsp; <span class="kbd">1–9</span> arm a patch &nbsp; <span class="kbd">R</span> roll back &nbsp; <span class="kbd">,</span> <span class="kbd">.</span> speed &nbsp; click a component to inspect it</p>
    </div>`;
  }

  showQuit() {
    if (this.ended) return;
    const o = this.el.overlay;
    this.resumeTo = this.speed;
    this.setSpeed(0);
    o.dataset.kind = "quit";
    o.hidden = false;
    o.innerHTML = `<div class="overlay-card"><h2>ABANDON SHIFT?</h2><p>The pager goes to someone else. Nothing from this shift is recorded.</p>
      <div style="display:flex;gap:10px;justify-content:center"><button class="btn" data-stay><b>KEEP THE PAGER</b></button><button class="btn" data-leave><b>HAND IT OFF</b></button></div></div>`;
  }

  /* ───────────────────────── inspector ───────────────────────── */

  async openInspector(nodeId) {
    this.inspecting = nodeId;
    sound.click();
    await this.refreshInspector();
    clearInterval(this.inspTimer);
    this.inspTimer = setInterval(() => this.refreshInspector(), 900);
  }

  closeInspector() {
    this.inspecting = null;
    clearInterval(this.inspTimer);
    this.el.inspector.hidden = true;
  }

  async refreshInspector() {
    const id = this.inspecting;
    if (!id || this.ended) return;
    let d;
    try {
      d = await get(`/api/game/inspect?sid=${encodeURIComponent(this.sid)}&nodeId=${encodeURIComponent(id)}`);
    } catch {
      return this.closeInspector();
    }
    if (this.inspecting !== id) return;
    const box = this.el.inspector;
    const cfg = Object.entries(d.config || {}).map(([k, v]) => `<span class="chip ${v === true ? "ok" : v === false ? "" : "info"}">${esc(k)}: ${esc(typeof v === "object" ? JSON.stringify(v) : v)}</span>`).join("");
    let body = "";
    if (d.badDeploys?.length) body += `<h5>BAD DEPLOYS HERE</h5>${d.badDeploys.map((b) => `<div class="page-why"><b>${esc(b.name)}</b> — ${esc(b.side)}</div>`).join("")}`;
    if (d.patches?.length) body += `<h5>PATCHES INSTALLED HERE</h5><div class="kv">${d.patches.map((p) => `<span class="chip ok">${esc(p)}</span>`).join("")}</div>`;
    if (cfg) body += `<h5>LIVE CONFIG</h5><div class="kv">${cfg}</div>`;
    for (const t of d.tables || []) {
      const cols = t.columns.slice(0, 5);
      body += `<h5>${esc(t.name)} · ${t.rowCount} ROW${t.rowCount === 1 ? "" : "S"} · node:sqlite</h5>`;
      body += t.rows.length
        ? `<table class="tbl"><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>${t.rows.slice(0, 5).map((r) => `<tr>${cols.map((c) => `<td title="${esc(r[c])}">${esc(r[c] ?? "∅")}</td>`).join("")}</tr>`).join("")}</table>`
        : '<div class="sub">no rows yet</div>';
    }
    if (d.sql?.length) body += `<h5>LAST SQL</h5><div class="oplog">${d.sql.map((q) => `<div class="${q.status === "ok" ? "" : "err"}" title="${esc(q.sql)}">${esc(q.sql)}</div>`).join("")}</div>`;
    if (d.queue) body += `<h5>QUEUE · ${esc(d.queue.mode)}</h5><div class="kv">${Object.entries(d.queue.counts).map(([k, v]) => `<span class="chip ${k === "DLQ" && v ? "warn" : ""}">${k} ${v}</span>`).join("")}</div>`;
    if (d.cache) body += `<h5>CACHE · ${esc(d.cache.mode)}</h5><div class="kv">${Object.entries(d.cache.stats).map(([k, v]) => `<span class="chip">${k} ${v}</span>`).join("")}</div>`;
    if (d.storage) body += `<h5>BLOBS</h5><div class="kv">${Object.entries(d.storage.stats).map(([k, v]) => `<span class="chip">${k} ${v}</span>`).join("")}</div>`;
    if (d.worker) body += `<h5>WORKER</h5><div class="kv"><span class="chip">processed ${d.worker.processed}</span>${d.worker.docs ? `<span class="chip">docs ${d.worker.docs}</span>` : ""}${d.worker.externalCalls ? `<span class="chip">external calls ${d.worker.externalCalls}</span>` : ""}</div>`;
    if (d.ops?.length) body += `<h5>RECENT OPS</h5><div class="oplog">${d.ops.slice().reverse().map((o) => `<div title="${esc(o)}">${esc(o)}</div>`).join("")}</div>`;
    const fault = d.fault?.crashed ? '<span class="chip bad">DOWN</span>' : d.fault?.latencyMs ? `<span class="chip warn">+${d.fault.latencyMs}ms</span>` : '<span class="chip ok">HEALTHY</span>';
    box.innerHTML = `<h4>${esc(d.label)} ${fault}<button class="btn btn-icon" data-close-insp>✕</button></h4><div class="sub">${esc(d.type)} · ${esc(d.id)}${d.note ? " · " + esc(d.note) : ""}</div>${body}`;
    box.hidden = false;
    const p = this.board.center(id);
    if (p) {
      const W = this.el.wrap.clientWidth;
      const left = p.x + 110 + 372 < W ? p.x + 100 : Math.max(8, p.x - 100 - 372);
      box.style.left = `${left}px`;
      box.style.top = `${Math.max(8, Math.min(this.el.wrap.clientHeight - box.offsetHeight - 8, p.y - 60))}px`;
    }
  }

  /* ───────────────────────── input ───────────────────────── */

  cardState(id) {
    return this.state?.hand.find((h) => h.id === id) || null;
  }

  canArm(id) {
    const h = this.cardState(id);
    if (!h || h.state !== "ready" || this.ended) return false;
    if (this.state.energy < h.cost) {
      sound.poor();
      this.el.energyGauge.classList.remove("is-short");
      void this.el.energyGauge.offsetWidth;
      this.el.energyGauge.classList.add("is-short");
      this.toast(`<b>${esc(h.name)}</b> needs ⚡${h.cost}. You have ⚡${this.state.energy.toFixed(1)} — healthy traffic earns more.`, "info");
      return false;
    }
    return true;
  }

  arm(id) {
    if (this.armed === id) return this.cancelAim();
    if (!this.canArm(id)) return;
    this.armed = id;
    sound.pick();
    this.closeInspector();
    this.board.setAiming(true, this.cardState(id).targets);
    this.renderHand(this.state);
  }

  cancelAim() {
    this.armed = null;
    this.board.setAiming(false);
    if (this.drag?.ghost) this.drag.ghost.remove();
    this.drag = null;
    if (this.state) this.renderHand(this.state);
  }

  async play(cardId, nodeId, from = null) {
    const h = this.cardState(cardId);
    this.cancelAim();
    if (!h || this.ended) return;
    let res;
    try {
      res = await post("/api/game/play", { sid: this.sid, cardId, nodeId });
    } catch {
      return;
    }
    const r = res.result;
    if (r.ok) {
      sound.drop();
      this.flyCard(cardId, nodeId, from);
      this.board.ring(nodeId, "#ffb84d", { r: 70, width: 3, life: 0.5 });
      this.feed("warn", `Rolling out <b>${esc(h.name)}</b> → ${esc(this.nodeLabel(nodeId))}…`);
    } else if (r.reason === "wrong_target") {
      sound.wrong();
      this.board.pulseClass(nodeId, "nope", 420);
      this.board.floater(nodeId, "NOT HERE", "bad", { dy: -42 });
      this.toast(`<b>${esc(h.name)}</b> doesn't belong on ${esc(this.nodeLabel(nodeId))}. ${esc(r.tip || "")}`);
    } else if (r.reason === "energy") {
      sound.poor();
    }
    this.apply(res.state);
  }

  nodeLabel(id) {
    return this.board.graph.nodes.find((n) => n.id === id)?.label || id;
  }

  flyCard(cardId, nodeId, from) {
    const src = from || this.cardEls.get(cardId)?.getBoundingClientRect();
    const dst = this.board.nodeEls.get(nodeId)?.getBoundingClientRect();
    if (!src || !dst) return;
    const h = this.cardState(cardId);
    const el = document.createElement("div");
    el.className = `card card-fly f-${h.family}`;
    el.innerHTML = `<div class="card-top"><span class="card-mono">${esc(h.mono)}</span></div><div class="card-name">${esc(h.name)}</div>`;
    el.style.cssText = `left:${src.left}px;top:${src.top}px;width:${src.width}px;height:${src.height}px;`;
    document.body.appendChild(el);
    requestAnimationFrame(() => {
      el.style.left = `${dst.left + dst.width / 2 - src.width / 2}px`;
      el.style.top = `${dst.top + dst.height / 2 - src.height / 2}px`;
      el.style.transform = "scale(0.15)";
      el.style.opacity = "0.2";
    });
    setTimeout(() => el.remove(), 360);
  }

  /** Revert a bad deploy: the on-call move that clears its side effect. */
  async rollback(cardId) {
    if (this.ended) return;
    const bad = this.state.bad.find((b) => b.id === cardId);
    if (!bad || bad.state !== "installed") return;
    try {
      const res = await post("/api/game/rollback", { sid: this.sid, cardId });
      if (res.result.ok) {
        sound.pick();
        this.board.ring(bad.nodeId, "#5be0ff", { r: 70, width: 3, life: 0.5 });
        this.feed("info", `Rolling back <b>${esc(bad.name)}</b> on ${esc(bad.node)}…`);
      }
      this.apply(res.state);
    } catch {
      // shift gone
    }
  }

  async askHint(incidentId) {
    try {
      const res = await post("/api/game/hint", { sid: this.sid, incidentId });
      if (res.result.ok) {
        this.hints.set(incidentId, res.result);
        sound.radar();
      }
      this.apply(res.state);
    } catch {
      // ignore
    }
  }

  bind() {
    // hand: click to arm, drag to deploy
    this.el.hand.addEventListener("pointerdown", (ev) => {
      const card = ev.target.closest(".card");
      if (!card || ev.button !== 0) return;
      this.drag = { id: card.dataset.id, x: ev.clientX, y: ev.clientY, active: false, ghost: null, rect: card.getBoundingClientRect() };
    });
    window.addEventListener("pointermove", (ev) => {
      const d = this.drag;
      if (!d) return;
      if (!d.active) {
        if (Math.hypot(ev.clientX - d.x, ev.clientY - d.y) < 7) return;
        if (!this.canArm(d.id)) {
          this.drag = null;
          return;
        }
        d.active = true;
        this.armed = null;
        sound.pick();
        this.closeInspector();
        const src = this.cardEls.get(d.id);
        d.ghost = src.cloneNode(true);
        d.ghost.className = `${src.className.replace("is-armed", "")} card-ghost`;
        document.body.appendChild(d.ghost);
        this.board.setAiming(true, this.cardState(d.id).targets);
        this.renderHand(this.state);
      }
      d.ghost.style.left = `${ev.clientX}px`;
      d.ghost.style.top = `${ev.clientY}px`;
      this.board.setDropHover(this.board.nodeAtPoint(ev.clientX, ev.clientY));
    });
    window.addEventListener("pointerup", (ev) => {
      const d = this.drag;
      if (!d) return;
      if (!d.active) {
        this.drag = null;
        this.arm(d.id);
        return;
      }
      const nodeId = this.board.nodeAtPoint(ev.clientX, ev.clientY);
      const from = d.ghost.getBoundingClientRect();
      d.ghost.remove();
      this.drag = null;
      if (nodeId) this.play(d.id, nodeId, from);
      else this.cancelAim();
    });
    window.addEventListener("pointercancel", () => this.drag && this.cancelAim());

    // board: click a component to deploy the armed patch, or inspect it
    $("#board-nodes").addEventListener("click", (ev) => {
      const pip = ev.target.closest("[data-rollback]");
      if (pip && !this.armed) return this.rollback(pip.dataset.rollback);
      const node = ev.target.closest(".node");
      if (!node) return;
      if (this.armed) this.play(this.armed, node.dataset.id);
      else if (this.inspecting === node.dataset.id) this.closeInspector();
      else this.openInspector(node.dataset.id);
    });
    $("#board-nodes").addEventListener("pointermove", (ev) => {
      if (this.armed) this.board.setDropHover(ev.target.closest(".node")?.dataset.id || null);
    });
    this.el.wrap.addEventListener("click", (ev) => {
      if (ev.target.closest(".node, .inspector, .overlay")) return;
      if (this.armed) this.cancelAim();
      this.closeInspector();
    });
    this.el.inspector.addEventListener("click", (ev) => ev.target.closest("[data-close-insp]") && this.closeInspector());

    this.el.overlay.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-go]")) this.setSpeed(1);
      else if (ev.target.closest("[data-stay]")) {
        this.el.overlay.hidden = true;
        this.el.overlay.dataset.kind = "";
        if (this.resumeTo) this.setSpeed(this.resumeTo);
      } else if (ev.target.closest("[data-leave]")) this.quit();
    });

    this.el.pagerOpen.addEventListener("click", (ev) => {
      const hint = ev.target.closest("[data-hint]");
      const loc = ev.target.closest("[data-locate]");
      const rb = ev.target.closest("[data-rollback]");
      if (rb) this.rollback(rb.dataset.rollback);
      if (hint) this.askHint(hint.dataset.hint);
      if (loc) {
        this.board.ring(loc.dataset.locate, "#ff4f6e", { r: 130, width: 4, life: 0.9 });
        this.board.pulseClass(loc.dataset.locate, "is-struck", 620);
      }
    });

    document.querySelector(".speed").addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-speed]");
      if (b && !this.ended) {
        sound.click();
        this.setSpeed(Number(b.dataset.speed));
      }
    });
    $("#btn-quit").addEventListener("click", () => this.showQuit());

    window.addEventListener("keydown", (ev) => {
      if (this.ended || !$("#screen-shift").classList.contains("is-active") || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (ev.code === "Space") {
        ev.preventDefault();
        this.togglePause();
      } else if (ev.key === "Escape") {
        if (this.armed || this.drag) this.cancelAim();
        else if (this.inspecting) this.closeInspector();
        else if (this.el.overlay.dataset.kind === "quit" && !this.el.overlay.hidden) this.el.overlay.querySelector("[data-stay]").click();
        else this.showQuit();
      } else if (ev.key.toLowerCase() === "r") {
        const bad = this.state.bad.filter((b) => b.state === "installed").pop();
        if (bad) this.rollback(bad.id);
      } else if (ev.key === ".") this.setSpeed(Math.min(3, Math.max(1, this.speed + 1)));
      else if (ev.key === ",") this.setSpeed(Math.max(1, this.speed - 1));
      else if (/^[1-9]$/.test(ev.key)) {
        const visible = this.state.hand.filter(inHand);
        const h = visible[Number(ev.key) - 1];
        if (h) this.arm(h.id);
      }
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && !this.ended && this.speed > 0) this.setSpeed(0);
    });
  }
}

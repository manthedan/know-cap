/**
 * KNOW CAP · ON-CALL — app shell: title, the rotation map, briefings, post-mortems, the runbook
 * (pattern collection) and Chaos Week (the gauntlet). A shift itself lives in shift.js.
 */
import { Shift } from "./shift.js";
import { thumbSvg, esc } from "./board.js";
import { sound } from "./audio.js";
import { get, $, fmt } from "./net.js";

const SAVE_KEY = "knowcap.oncall.v1";
const RANK_ORDER = ["F", "C", "B", "A", "S"];
const GAUNTLET_LEN = 5;

const defaults = () => ({ best: {}, cards: {}, incidents: {}, difficulty: "junior", muted: false, coached: false, gauntletBest: 0, gauntletMods: [], shifts: 0 });
function loadSave() {
  try {
    return { ...defaults(), ...JSON.parse(localStorage.getItem(SAVE_KEY) || "{}") };
  } catch {
    return defaults();
  }
}
const save = loadSave();
const persist = () => {
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(save));
  } catch {
    // private mode: progress simply is not kept
  }
};

let catalog = null;
let shift = null;
let run = null; // active gauntlet: { levels, idx, budget, score, perks, difficulty }
let current = null; // { levelId, difficulty }

/* ───────────────────────── screens & modal ───────────────────────── */

function show(name) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("is-active", s.id === `screen-${name}`));
  $("#backdrop").style.opacity = name === "shift" ? "0" : "1";
}

const modalEl = $("#modal");
const modalCard = $("#modal-card");
let modalDismissable = true;
function openModal(html, { narrow = false, dismissable = true } = {}) {
  modalCard.className = `modal-card${narrow ? " narrow" : ""}`;
  modalCard.innerHTML = html;
  modalCard.scrollTop = 0;
  modalDismissable = dismissable;
  modalEl.hidden = false;
}
function closeModal() {
  modalEl.hidden = true;
  modalCard.innerHTML = "";
}
modalEl.addEventListener("click", (ev) => {
  if (ev.target === modalEl && modalDismissable) closeModal();
});
window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !modalEl.hidden && modalDismissable) closeModal();
  if (ev.key.toLowerCase() === "m" && !ev.metaKey && !ev.ctrlKey && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName || "")) toggleMute();
});

function toggleMute() {
  save.muted = !save.muted;
  sound.unlock();
  sound.setMuted(save.muted);
  persist();
  paintMute();
}
function paintMute() {
  for (const id of ["#btn-mute", "#btn-mute-map"]) {
    const b = $(id);
    b.textContent = save.muted ? "×" : "♪";
    b.classList.toggle("is-on", !save.muted);
  }
}

/* ───────────────────────── progress helpers ───────────────────────── */

const allLevelIds = () => catalog.rotation.flatMap((t) => t.levels);
const cleared = () => allLevelIds().filter((id) => (save.best[id]?.stars || 0) > 0).length;
const totalStars = () => allLevelIds().reduce((a, id) => a + (save.best[id]?.stars || 0), 0);
const tierOpen = (tier) => cleared() >= tier.unlock;
const levelOpen = (id) => tierOpen(catalog.rotation.find((t) => t.levels.includes(id)));
const starsHtml = (n) => `<span class="stars">${[0, 1, 2].map((i) => (i < n ? "<b>★</b>" : "☆")).join("")}</span>`;
function patternCounts() {
  let have = 0;
  let total = 0;
  for (const id of allLevelIds()) {
    const real = catalog.levels[id].cards.filter((c) => c.kind !== "decoy");
    total += real.length;
    have += real.filter((c) => (save.cards[id] || []).includes(c.id)).length;
  }
  return { have, total };
}

/* ───────────────────────── the rotation map ───────────────────────── */

function renderMap() {
  const pc = patternCounts();
  $("#map-stats").innerHTML = `
    <span class="chip warn">★ ${totalStars()} / ${allLevelIds().length * 3}</span>
    <span class="chip ok">${cleared()} / 12 services held</span>
    <span class="chip info">${pc.have} / ${pc.total} patterns learned</span>
    ${save.gauntletBest ? `<span class="chip">Chaos Week best ${fmt(save.gauntletBest)}</span>` : ""}`;
  $("#codex-count").textContent = `${pc.have}/${pc.total} patterns`;
  $("#map-body").innerHTML = catalog.rotation.map((tier) => {
    const open = tierOpen(tier);
    return `<section class="tier${open ? "" : " locked"}">
      <div class="tier-head"><h2>${esc(tier.name)}</h2><span>${open ? "on the schedule" : `locked — hold ${tier.unlock} services to join (${cleared()}/${tier.unlock})`}</span></div>
      <div class="tier-grid">${tier.levels.map((id) => {
        const L = catalog.levels[id];
        const best = save.best[id];
        return `<button class="svc-card${open ? "" : " locked"}" data-level="${id}" ${open ? "" : "disabled"}>
          <div class="svc-card-top"><span class="svc-card-code">${esc(L.code)}</span><span class="svc-card-host">${esc(L.codename)}</span>${best ? `<span class="svc-card-rank rank-${best.rank}">${best.rank}</span>` : ""}</div>
          <h3>${esc(L.title)}</h3>
          <p>${esc(L.tagline)}</p>
          <div class="svc-thumb">${thumbSvg(L.graph)}</div>
          <div class="svc-card-foot">${starsHtml(best?.stars || 0)}<span class="chip" style="margin-left:auto">${L.incidents.length} incidents</span>${best ? `<span class="chip">${fmt(best.score)}</span>` : ""}</div>
        </button>`;
      }).join("")}</div>
    </section>`;
  }).join("");
}

$("#map-body").addEventListener("click", (ev) => {
  const card = ev.target.closest(".svc-card");
  if (!card || card.disabled) return;
  sound.click();
  openBriefing(card.dataset.level);
});

/* ───────────────────────── briefing ───────────────────────── */

function diffButtons(selected) {
  return `<div class="diff">${catalog.difficulties.map((d) => `<button class="btn${d.id === selected ? " is-on" : ""}" data-diff="${d.id}"><b>${esc(d.name.toUpperCase())} · ×${d.scoreMult}</b><small>${esc(d.blurb)}</small></button>`).join("")}</div>`;
}

function openBriefing(levelId) {
  const L = catalog.levels[levelId];
  const best = save.best[levelId];
  const decoys = L.cards.filter((c) => c.kind === "decoy").length;
  openModal(`
    <div class="modal-head"><div><div class="modal-kicker">${esc(L.code)} · ${esc(L.codename)} · ${esc(L.axis)}</div><h2>${esc(L.title)}</h2></div><button class="btn btn-icon" data-close>✕</button></div>
    <div class="brief-grid">
      <div>
        <p class="lede">${esc(L.prompt)}</p>
        <div class="brief-thumb">${thumbSvg(L.graph, { w: 460, h: 190 })}</div>
        <div class="brief-facts">${L.scale.map((s) => `<span class="chip">${esc(s)}</span>`).join("")}</div>
        <h3 class="sec">TONIGHT'S FORECAST</h3>
        <div class="brief-facts"><span class="chip warn">${L.incidents.length} incidents</span><span class="chip bad">then a chaos storm</span><span class="chip info">${L.cards.length} patches in hand</span><span class="chip">${decoys} of them are bad ideas</span></div>
      </div>
      <div>
        <h3 class="sec" style="margin-top:0">HOW A SHIFT WORKS</h3>
        <ul class="rules">
          <li><span class="n">1</span><span>You inherit the <b>naive architecture</b>. It is live: real requests, real SQLite rows.</span></li>
          <li><span class="n">2</span><span>The <b>radar</b> names each incident before it lands. Read it. That is the whole job.</span></li>
          <li><span class="n">3</span><span><b>Drag a patch</b> onto the component where that pattern lives. Healthy traffic earns the ⚡ to pay for it.</span></li>
          <li><span class="n">4</span><span>Each incident is replayed on the <b>real engine</b>. Held → DEFENDED. Not held → it burns <b>error budget</b> until you ship the fix.</span></li>
        </ul>
        <h3 class="sec">ROTATION SLOT</h3>
        ${diffButtons(save.difficulty)}
      </div>
    </div>
    <div class="modal-foot">${best ? `<span class="chip">best <b class="rank-${best.rank}" style="margin:0 4px">${best.rank}</b> ${fmt(best.score)} on ${esc(best.difficulty)}</span>` : '<span class="chip">no shift on record</span>'}<span class="spacer"></span>
      <button class="btn" data-close><b>NOT TONIGHT</b></button><button class="btn btn-primary" data-start="${levelId}">TAKE THE PAGER</button></div>`);
}

modalCard.addEventListener("click", (ev) => {
  const t = ev.target;
  if (t.closest("[data-close]")) return closeModal();
  const diff = t.closest("[data-diff]");
  if (diff) {
    save.difficulty = diff.dataset.diff;
    persist();
    sound.click();
    modalCard.querySelectorAll("[data-diff]").forEach((b) => b.classList.toggle("is-on", b === diff));
    updateGauntletMult();
    return;
  }
  const mod = t.closest("[data-mod]");
  if (mod) {
    const id = mod.dataset.mod;
    const set = new Set(save.gauntletMods || []);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    save.gauntletMods = [...set];
    persist();
    sound.click();
    mod.classList.toggle("is-on", set.has(id));
    updateGauntletMult();
    return;
  }
  const start = t.closest("[data-start]");
  if (start) return startShift(start.dataset.start);
  if (t.closest("[data-retry]")) return startShift(current.levelId);
  if (t.closest("[data-map]")) return backToMap();
  const next = t.closest("[data-next]");
  if (next) {
    closeModal();
    backToMap();
    return openBriefing(next.dataset.next);
  }
  if (t.closest("[data-gauntlet-begin]")) return beginGauntlet();
  if (t.closest("[data-gauntlet-continue]")) return gauntletContinue();
  const perk = t.closest("[data-perk]");
  if (perk) return gauntletPick(perk.dataset.perk);
});

/* ───────────────────────── playing a shift ───────────────────────── */

async function startShift(levelId, opts = {}) {
  closeModal();
  sound.unlock();
  sound.setMuted(save.muted);
  current = { levelId, difficulty: opts.difficulty || save.difficulty };
  show("shift");
  try {
    await shift.start({
      levelId,
      difficulty: current.difficulty,
      perks: opts.perks || [],
      modifiers: opts.modifiers || [],
      budget: opts.budget ?? 100,
      coach: !save.coached,
    });
  } catch (err) {
    backToMap();
    openModal(`<div class="modal-head"><h2>COULD NOT START</h2><button class="btn btn-icon" data-close>✕</button></div><p class="lede">${esc(err.message)}</p>`, { narrow: true });
  }
}

function backToMap() {
  closeModal();
  run = null;
  renderMap();
  show("map");
}

function recordShift(report, state) {
  const id = state.levelId;
  save.coached = true;
  save.shifts += 1;
  const seenCards = new Set(save.cards[id] || []);
  for (const c of report.cards) if (c.installed) seenCards.add(c.id);
  save.cards[id] = [...seenCards];
  const seenInc = new Set(save.incidents[id] || []);
  for (const i of report.incidents) if (i.main !== "pending") seenInc.add(i.id);
  save.incidents[id] = [...seenInc];
  const prev = save.best[id];
  const better = !prev || RANK_ORDER.indexOf(report.rank) > RANK_ORDER.indexOf(prev.rank) || (report.rank === prev.rank && report.score > prev.score);
  let unlockedTier = null;
  if (report.outcome === "survived" && !run) {
    const before = cleared();
    if (better) save.best[id] = { rank: report.rank, stars: Math.max(report.stars, prev?.stars || 0), score: report.score, difficulty: state.difficulty };
    else save.best[id].stars = Math.max(report.stars, prev.stars || 0);
    const after = cleared();
    unlockedTier = catalog.rotation.find((t) => t.unlock > before && t.unlock <= after) || null;
  }
  persist();
  return { better, unlockedTier };
}

const STATE_CHIP = {
  defended: '<span class="chip ok">DEFENDED</span>',
  mitigated: '<span class="chip info">MITIGATED</span>',
  breached: '<span class="chip bad">BREACHED</span>',
  pending: '<span class="chip">NEVER CAME</span>',
};

function postMortemHtml(report, state, extra) {
  const won = report.outcome === "survived";
  const headline = !won ? "Paged out" : report.rank === "S" ? "Flawless shift" : report.stats.breached ? "Shift survived" : "Shift held";
  const sub = !won
    ? `SEV-0 at ${$("#clock").textContent}. The error budget hit zero and the pager went up the chain.`
    : report.rank === "S"
      ? "Nothing got through. Every incident hit a wall you had already built."
      : `Handoff at 06:00 with ${report.budget}% of the error budget left.`;
  const rows = report.incidents.map((i) => {
    const cls = i.stillOpen ? "bad" : i.main === "defended" && i.storm !== "breached" ? "good" : i.main === "pending" ? "" : "meh";
    const seen = i.main !== "pending";
    return `<div class="pm-row ${cls}">
      <div><h4>${esc(i.name)}</h4><div class="chips">${STATE_CHIP[i.main]}${i.storm !== "pending" ? `<span class="chip">storm</span>${STATE_CHIP[i.storm]}` : ""}${i.mttr != null ? `<span class="chip">MTTR ${(i.mttr / 2).toFixed(1)}s</span>` : ""}${i.stillOpen ? '<span class="chip bad">STILL OPEN</span>' : ""}</div></div>
      <div>${seen ? `<p><b>${i.main === "defended" ? "What it would have done:" : "What went wrong:"}</b> ${esc(i.why)}</p><p><b>Holds with:</b> ${i.counters.map((set) => set.map(esc).join(" + ")).join(" &nbsp;·or·&nbsp; ")}</p>` : "<p>You were paged out before this one arrived.</p>"}</div>
    </div>`;
  }).join("");
  const bonusRows = (report.cards || []).filter((c) => c.bonus).map((c) => `<div class="pm-row ${c.installed ? "good" : ""}">
      <div><h4>${esc(c.name)}</h4><div class="chips">${c.installed ? '<span class="chip ok">INSTALLED</span><span class="chip info">ARCHITECT</span>' : '<span class="chip">OPTIONAL · SKIPPED</span>'}</div></div>
      <div><p><b>Why it exists:</b> ${esc(c.teach)}</p><p>Not required to stop tonight's incidents — installing every non-decoy pattern completes the reference architecture for the <b>+600 ARCHITECT</b> bonus.</p></div>
    </div>`).join("");
  const roasts = report.deploys.filter((d) => d.decoy).map((d) => `<div><b>${esc(d.name)}</b> ${d.inherited ? '<span class="chip warn">inherited debt</span> ' : ""}${d.rolledBackAfter != null ? `<span class="chip info">rolled back after ${(d.rolledBackAfter / 2).toFixed(1)}s</span>` : '<span class="chip bad">never rolled back</span>'} ${esc(d.roast)}</div>`).join("");
  const st = report.stats;
  return `
    <div class="pm-top">
      <div class="pm-rank rank-${report.rank}">${report.rank}</div>
      <div class="pm-head"><div class="modal-kicker">POST-MORTEM · ${esc(state.code)} ${esc(state.codename)} · ${esc(state.difficulty.toUpperCase())}${report.scoreMult > 1 ? ` · ×${report.scoreMult.toFixed(2)}` : ""}</div><h2>${headline}</h2><p>${sub}</p></div>
      <div class="pm-score"><div class="l">SCORE</div><div class="n" id="pm-score">0</div>${starsHtml(report.stars)}</div>
    </div>
    <div class="pm-stats">
      <span class="chip ${report.budget >= 75 ? "ok" : report.budget >= 45 ? "warn" : "bad"}">error budget ${report.budget}%</span>
      ${report.scoreMult > 1 ? `<span class="chip warn">multiplier ×${report.scoreMult.toFixed(2)}</span>` : ""}
      <span class="chip ok">${st.defended} defended</span><span class="chip info">${st.mitigated} mitigated</span><span class="chip ${st.breached ? "bad" : ""}">${st.breached} breach${st.breached === 1 ? "" : "es"}</span>
      <span class="chip">${fmt(st.served)} requests served</span>${st.failed ? `<span class="chip bad">${st.failed} failed</span>` : ""}
      <span class="chip">best combo ×${(1 + Math.min(8, report.bestCombo) * 0.25).toFixed(2)}</span>
      ${st.slow ? `<span class="chip warn">${st.slow} slow</span>` : ""}${st.dupes ? `<span class="chip bad">${st.dupes} duplicate writes</span>` : ""}${st.rollbacks ? `<span class="chip info">${st.rollbacks} rollback${st.rollbacks > 1 ? "s" : ""}</span>` : ""}
      ${st.hints ? `<span class="chip warn">${st.hints} runbook${st.hints > 1 ? "s" : ""} opened</span>` : ""}${st.wrongDrops ? `<span class="chip warn">${st.wrongDrops} misplaced</span>` : ""}
      ${report.architect ? '<span class="chip ok">ARCHITECT · full reference built +600</span>' : ""}${extra?.better && won ? '<span class="chip warn">NEW BEST</span>' : ""}
    </div>
    <h3 class="sec">WHAT HAPPENED, AND WHY</h3>
    <div class="pm-inc">${rows}</div>
    ${bonusRows ? `<h3 class="sec">BONUS ARCHITECTURE</h3><div class="pm-inc">${bonusRows}</div>` : ""}
    ${roasts ? `<div class="pm-roast"><b>Bad deploys —</b>${roasts}</div>` : ""}`;
}

function countUp(el, to) {
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / 900);
    el.textContent = fmt(to * (1 - (1 - k) ** 3));
    if (k < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function onShiftEnd(report, state) {
  const extra = recordShift(report, state);
  const won = report.outcome === "survived";
  let foot;
  if (run) {
    run.score += report.score;
    run.budget = report.budget;
    run.results.push({ levelId: state.levelId, rank: report.rank, score: report.score });
    const last = run.idx >= run.levels.length - 1;
    foot = !won || last
      ? `<span class="chip warn">CHAOS WEEK ${won ? "COMPLETE" : "OVER"} · ${fmt(run.score)}</span><span class="spacer"></span><button class="btn btn-primary" data-gauntlet-continue>${won ? "COLLECT" : "DEBRIEF"}</button>`
      : `<span class="chip warn">CHAOS WEEK · shift ${run.idx + 1}/${run.levels.length} · total ${fmt(run.score)}</span><span class="spacer"></span><button class="btn btn-primary" data-gauntlet-continue>CHOOSE A PERK →</button>`;
  } else {
    const ids = allLevelIds();
    const nextId = ids.slice(ids.indexOf(state.levelId) + 1).concat(ids).find((id) => id !== state.levelId && levelOpen(id) && !(save.best[id]?.stars > 0));
    foot = `${extra.unlockedTier ? `<span class="chip ok">UNLOCKED · ${esc(extra.unlockedTier.name)}</span>` : ""}<span class="spacer"></span>
      <button class="btn" data-map><b>ROTATION</b></button><button class="btn" data-retry><b>${won ? "RUN IT AGAIN" : "RETRY SHIFT"}</b></button>
      ${won && nextId ? `<button class="btn btn-primary" data-next="${nextId}">NEXT SERVICE →</button>` : ""}`;
  }
  openModal(`${postMortemHtml(report, state, extra)}<div class="modal-foot">${foot}</div>`, { dismissable: false });
  countUp($("#pm-score"), report.score);
  for (let i = 0; i < report.stars; i++) setTimeout(() => sound.star(i), 700 + i * 180);
}

/* ───────────────────────── Chaos Week (gauntlet) ───────────────────────── */

function runMultiplier(diffId, mods = [], perks = []) {
  const d = catalog.difficulties.find((x) => x.id === diffId);
  let m = d ? d.scoreMult : 1;
  for (const id of mods) {
    const mod = (catalog.modifiers || []).find((x) => x.id === id);
    if (mod?.mult) m *= mod.mult;
  }
  for (const id of perks) {
    const p = catalog.perks.find((x) => x.id === id);
    if (p?.mult) m *= p.mult;
  }
  return Math.round(m * 100) / 100;
}

function updateGauntletMult() {
  const el = $("#gauntlet-mult");
  if (!el) return;
  const mods = (save.gauntletMods || []).filter((id) => catalog.modifiers.some((m) => m.id === id));
  const mult = runMultiplier(save.difficulty, mods);
  el.textContent = `SCORE ×${mult.toFixed(2)}${mods.length ? ` · ${mods.length} PACT${mods.length > 1 ? "S" : ""}` : ""}`;
  el.className = `chip ${mods.length ? "bad" : mult > 1 ? "warn" : "info"}`;
}

function openGauntlet() {
  const open = cleared() >= 2;
  const active = new Set((save.gauntletMods || []).filter((id) => catalog.modifiers.some((m) => m.id === id)));
  const mult = runMultiplier(save.difficulty, [...active]);
  const pacts = (catalog.modifiers || []).map((m) => `
    <button class="pact${active.has(m.id) ? " is-on" : ""}" data-mod="${m.id}">
      <div class="pact-top"><span class="pact-mono">${esc(m.mono)}</span><span class="pact-mult">×${m.mult.toFixed(2)}</span></div>
      <b>${esc(m.name)}</b>
      <span>${esc(m.blurb)}</span>
    </button>`).join("");
  openModal(`
    <div class="modal-head"><div><div class="modal-kicker">ROGUELIKE MODE</div><h2>Chaos Week</h2></div><button class="btn btn-icon" data-close>✕</button></div>
    <p class="lede">Five shifts on five random services, back to back. Your <b>error budget carries over</b>, and after every shift you draft one <b>perk</b> — play safe or stack risky score multipliers. Stack <b>SLA Pacts</b> below to crank up the heat and multiply your score.</p>
    <div class="brief-facts"><span class="chip warn">5 shifts</span><span class="chip bad">one error budget</span><span class="chip info">4 perk drafts</span>${save.gauntletBest ? `<span class="chip ok">best ${fmt(save.gauntletBest)}</span>` : ""}</div>
    <h3 class="sec">ROTATION SLOT</h3>${diffButtons(save.difficulty)}
    <h3 class="sec">SLA PACTS · OPTIONAL HEAT (MULTIPLIERS STACK)</h3>
    <div class="pact-grid">${pacts}</div>
    <div class="modal-foot">${open ? `<span class="chip ${active.size ? "bad" : mult > 1 ? "warn" : "info"}" id="gauntlet-mult">SCORE ×${mult.toFixed(2)}${active.size ? ` · ${active.size} PACT${active.size > 1 ? "S" : ""}` : ""}</span>` : `<span class="chip warn">Hold 2 services first (${cleared()}/2)</span>`}<span class="spacer"></span><button class="btn" data-close><b>BACK</b></button><button class="btn btn-primary" data-gauntlet-begin ${open ? "" : "disabled"}>BEGIN THE WEEK</button></div>`);
}

function beginGauntlet() {
  const pool = allLevelIds().filter(levelOpen);
  const levels = [];
  while (levels.length < GAUNTLET_LEN) {
    const bag = pool.filter((id) => !levels.includes(id));
    const from = bag.length ? bag : pool;
    levels.push(from[Math.floor(Math.random() * from.length)]);
  }
  const modifiers = (save.gauntletMods || []).filter((id) => catalog.modifiers.some((m) => m.id === id));
  const healBetween = modifiers.includes("five_nines") ? 5 : 20;
  run = { levels, idx: 0, budget: 100, score: 0, perks: [], modifiers, healBetween, difficulty: save.difficulty, results: [] };
  const r = run;
  startShift(levels[0], { difficulty: r.difficulty, perks: [], modifiers: r.modifiers, budget: 100 }).then(() => (run = r));
}

function gauntletTrack() {
  return `<div class="g-track">${run.levels.map((_, i) => `<div class="g-step${i < run.idx ? " done" : i === run.idx ? " now" : ""}"></div>`).join("")}</div>`;
}

function draftPerkPool(owned) {
  const avail = catalog.perks.filter((p) => !owned.has(p.id));
  const risky = avail.filter((p) => p.risk).sort(() => Math.random() - 0.5);
  const safe = avail.filter((p) => !p.risk).sort(() => Math.random() - 0.5);
  const picks = [];
  if (risky.length) picks.push(risky.shift());
  while (picks.length < 3 && safe.length) picks.push(safe.shift());
  while (picks.length < 3 && risky.length) picks.push(risky.shift());
  return picks.sort(() => Math.random() - 0.5);
}

function gauntletContinue() {
  const lastResult = run.results[run.results.length - 1];
  const dead = lastResult.rank === "F";
  const finished = run.idx >= run.levels.length - 1;
  const totalMult = runMultiplier(run.difficulty, run.modifiers, run.perks);
  if (dead || finished) {
    const best = run.score > save.gauntletBest;
    if (best) save.gauntletBest = run.score;
    persist();
    openModal(`
      <div class="modal-head"><div><div class="modal-kicker">CHAOS WEEK · ${dead ? "PAGED OUT" : "SURVIVED"} · FINAL ×${totalMult.toFixed(2)}</div><h2>${dead ? `Week ended on shift ${run.idx + 1}` : "You held the whole week"}</h2></div></div>
      <div class="pm-top" style="grid-template-columns:1fr auto"><div class="pm-stats" style="margin:0">${run.results.map((r) => `<span class="chip">${esc(catalog.levels[r.levelId].code)} <b class="rank-${r.rank}" style="margin:0 4px">${r.rank}</b> ${fmt(r.score)}</span>`).join("")}${run.modifiers.map((id) => `<span class="chip bad">${esc(catalog.modifiers.find((m) => m.id === id).name)}</span>`).join("")}${run.perks.map((id) => {
        const p = catalog.perks.find((x) => x.id === id);
        return `<span class="chip ${p?.risk ? "bad" : "warn"}">${esc(p.name)}</span>`;
      }).join("")}</div>
      <div class="pm-score"><div class="l">WEEK SCORE</div><div class="n">${fmt(run.score)}</div>${best ? '<span class="chip warn">NEW BEST</span>' : `<span class="chip">best ${fmt(save.gauntletBest)}</span>`}</div></div>
      <div class="modal-foot"><button class="btn btn-primary" data-map>BACK TO THE ROTATION</button></div>`, { narrow: true, dismissable: false });
    (dead ? sound.lose : sound.win).call(sound);
    return;
  }
  const owned = new Set(run.perks);
  const pool = draftPerkPool(owned);
  run.idx += 1;
  const nextL = catalog.levels[run.levels[run.idx]];
  const nextBudget = Math.min(100, run.budget + run.healBetween);
  openModal(`
    <div class="modal-head"><div><div class="modal-kicker">CHAOS WEEK · SHIFT ${run.idx + 1} OF ${run.levels.length} · budget ${nextBudget.toFixed(0)}% (+${run.healBetween}%) · ×${totalMult.toFixed(2)} · total ${fmt(run.score)}</div><h2>Draft one perk</h2></div></div>
    ${gauntletTrack()}
    <p class="lede">Next up: <b>${esc(nextL.code)} ${esc(nextL.title)}</b> — ${esc(nextL.tagline)}</p>
    <div class="perk-grid">${pool.map((p) => `<button class="perk${p.risk ? " is-risk" : ""}" data-perk="${p.id}"><div class="perk-top"><span class="m">${esc(p.mono)}</span>${p.risk ? `<span class="chip bad">RISK · ×${p.mult.toFixed(2)}</span>` : '<span class="chip ok">BUFF</span>'}</div><b>${esc(p.name)}</b><span>${esc(p.blurb)}</span></button>`).join("")}</div>`, { dismissable: false });
}

function gauntletPick(perkId) {
  sound.deployed();
  run.perks.push(perkId);
  const r = run;
  startShift(r.levels[r.idx], { difficulty: r.difficulty, perks: r.perks, modifiers: r.modifiers, budget: Math.min(100, r.budget + r.healBetween) }).then(() => (run = r));
}

/* ───────────────────────── runbook (collection) + help ───────────────────────── */

function openCodex() {
  const pc = patternCounts();
  const body = catalog.rotation.flatMap((t) => t.levels).map((id) => {
    const L = catalog.levels[id];
    const have = new Set(save.cards[id] || []);
    const inc = new Set(save.incidents[id] || []);
    const cards = L.cards.map((c) => {
      if (!have.has(c.id)) return '<div class="cx unknown">?</div>';
      return `<div class="cx f-${c.family}${c.kind === "decoy" ? " decoy" : ""}"><b>${esc(c.name)}${c.kind === "decoy" ? " · bad idea" : ""}</b><p>${esc(c.teach)}</p></div>`;
    }).join("");
    const incidents = L.incidents.map((i) => (inc.has(i.id) ? `<span class="chip warn" title="${esc(i.why)}">${esc(i.name)}</span>` : '<span class="chip">???</span>')).join("");
    return `<div class="codex-svc"><h3><span class="svc-card-code">${esc(L.code)}</span>${esc(L.title)}</h3><div class="kv" style="margin-bottom:8px">${incidents}</div><div class="codex-grid">${cards}</div></div>`;
  }).join("");
  openModal(`<div class="modal-head"><div><div class="modal-kicker">${pc.have} OF ${pc.total} PATTERNS LEARNED</div><h2>The Runbook</h2></div><button class="btn btn-icon" data-close>✕</button></div>
    <p class="lede">Every patch you have shipped in a shift is written down here, with the reason it works. Deploy a card once to learn it for good.</p>${body}`);
}

function openHelp() {
  openModal(`<div class="modal-head"><div><div class="modal-kicker">60 SECONDS</div><h2>How to play</h2></div><button class="btn btn-icon" data-close>✕</button></div>
    <ul class="rules">
      <li><span class="n">1</span><span><b>You are on call</b> for a live system. Packets on the board are real requests through a real toy architecture — real routing, real <code>node:sqlite</code> rows. Click any component to look inside it.</span></li>
      <li><span class="n">2</span><span><b>The radar</b> at the top shows what is coming. Unknown blips become named incidents as they get close; the pager panel tells you what each one will do.</span></li>
      <li><span class="n">3</span><span><b>Patches</b> are distributed-systems patterns. Drag one onto the component where it belongs (or press its number, then click). It costs <b>⚡ deploy points</b> — earned by healthy traffic — and takes a few seconds to roll out.</span></li>
      <li><span class="n">4</span><span>When an incident lands it is <b>replayed against your current architecture</b>. If it holds: DEFENDED, combo up. If not: BREACHED — you lose a chunk of <b>error budget</b> and keep burning until the right patch is live.</span></li>
      <li><span class="n">5</span><span>Stuck? <b>Open the runbook</b> on an open incident — it names the fix, for a price. Some incidents need two patches.</span></li>
      <li><span class="n">!</span><span>Some cards are <b>bad ideas</b>, and they really backfire: added latency, restart loops, duplicate writes, a cloud bill. When production gets worse after a deploy, <b>roll it back</b> — click its ↩ badge on the component, the Roll Back button in the pager, or press <span class="kbd">R</span>.</span></li>
      <li><span class="n">6</span><span>Survive to 06:00, including the <b>chaos storm</b> at the end. Zero breaches is an <b class="rank-S">S</b>.</span></li>
    </ul>
    <div class="modal-foot"><span class="kbd">Space</span> pause <span class="kbd">1–9</span> arm patch <span class="kbd">R</span> roll back <span class="kbd">,</span><span class="kbd">.</span> speed <span class="kbd">M</span> mute <span class="kbd">Esc</span> cancel<span class="spacer"></span><button class="btn btn-primary" data-close>GOT IT</button></div>`, { narrow: true });
}

/* ───────────────────────── backdrop: a quiet network at night ───────────────────────── */

function backdrop() {
  const cv = $("#backdrop");
  const c = cv.getContext("2d");
  let W = 0;
  let H = 0;
  let pts = [];
  let links = [];
  let pk = [];
  const resize = () => {
    const dpr = Math.min(2, devicePixelRatio || 1);
    W = innerWidth;
    H = innerHeight;
    cv.width = W * dpr;
    cv.height = H * dpr;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cols = Math.ceil(W / 190);
    const rows = Math.ceil(H / 150);
    pts = [];
    for (let y = 0; y <= rows; y++) for (let x = 0; x <= cols; x++) pts.push({ x: x * 190 + (Math.random() - 0.5) * 90, y: y * 150 + (Math.random() - 0.5) * 70, r: Math.random() });
    links = [];
    pts.forEach((p, i) => {
      for (let j = i + 1; j < pts.length; j++) {
        const d = Math.hypot(p.x - pts[j].x, p.y - pts[j].y);
        if (d < 230 && Math.random() < 0.5) links.push([i, j]);
      }
    });
    pk = [];
  };
  addEventListener("resize", resize);
  resize();
  let last = performance.now();
  const frame = (now) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (cv.style.opacity !== "0" && !document.hidden) {
      c.clearRect(0, 0, W, H);
      c.strokeStyle = "rgba(70,90,140,0.16)";
      c.lineWidth = 1;
      for (const [a, b] of links) {
        c.beginPath();
        c.moveTo(pts[a].x, pts[a].y);
        c.lineTo(pts[b].x, pts[b].y);
        c.stroke();
      }
      for (const p of pts) {
        c.fillStyle = p.r > 0.93 ? "rgba(255,184,77,0.75)" : "rgba(110,135,190,0.32)";
        c.fillRect(p.x - 2.5, p.y - 2.5, 5, 5);
      }
      if (pk.length < 26 && Math.random() < 0.3 && links.length) {
        const l = links[Math.floor(Math.random() * links.length)];
        pk.push({ l, t: 0, rev: Math.random() < 0.5, bad: Math.random() < 0.07, v: 0.35 + Math.random() * 0.5 });
      }
      for (const p of pk) {
        p.t += dt * p.v;
        const a = pts[p.l[p.rev ? 1 : 0]];
        const b = pts[p.l[p.rev ? 0 : 1]];
        const x = a.x + (b.x - a.x) * p.t;
        const y = a.y + (b.y - a.y) * p.t;
        c.fillStyle = p.bad ? "#ff4f6e" : "#5be0ff";
        c.shadowColor = c.fillStyle;
        c.shadowBlur = 10;
        c.beginPath();
        c.arc(x, y, 2.2, 0, 7);
        c.fill();
        c.shadowBlur = 0;
      }
      pk = pk.filter((p) => p.t < 1);
      const g = c.createRadialGradient(W / 2, H * 0.45, 80, W / 2, H * 0.45, Math.max(W, H) * 0.75);
      g.addColorStop(0, "rgba(8,11,18,0.55)");
      g.addColorStop(1, "rgba(8,11,18,0.94)");
      c.fillStyle = g;
      c.fillRect(0, 0, W, H);
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/* ───────────────────────── boot ───────────────────────── */

async function boot() {
  backdrop();
  paintMute();
  try {
    catalog = await get("/api/game/catalog");
  } catch (err) {
    $(".title-tag").textContent = `Could not reach the game server: ${err.message}`;
    return;
  }
  shift = new Shift({ onEnd: onShiftEnd, onQuit: backToMap, perkDefs: catalog.perks, modifierDefs: catalog.modifiers || [] });
  $("#btn-clock-in").addEventListener("click", () => {
    sound.unlock();
    sound.setMuted(save.muted);
    sound.deployed();
    renderMap();
    show("map");
    if (!save.coached && !save.shifts) openHelp();
  });
  $("#btn-gauntlet").addEventListener("click", () => (sound.click(), openGauntlet()));
  $("#btn-codex").addEventListener("click", () => (sound.click(), openCodex()));
  $("#btn-help").addEventListener("click", () => (sound.click(), openHelp()));
  $("#btn-mute").addEventListener("click", toggleMute);
  $("#btn-mute-map").addEventListener("click", toggleMute);
  // deep links for testing / sharing: /?level=07-job-scheduler&difficulty=senior
  const q = new URLSearchParams(location.search);
  if (q.get("level") && catalog.levels[q.get("level")]) {
    if (q.get("difficulty")) save.difficulty = q.get("difficulty");
    renderMap();
    startShift(q.get("level"));
  } else if (q.has("map")) {
    renderMap();
    show("map");
  }
  window.__knowcap = { shift: () => shift, save, catalog };
}

boot();

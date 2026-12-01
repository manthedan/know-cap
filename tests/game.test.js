import test from "node:test";
import assert from "node:assert/strict";
import { GAME_LEVELS, ROTATION, DIFFICULTIES, PERKS, MODIFIERS, DECOYS } from "../server/game/content.js";
import { getLevel } from "../server/levels/index.js";
import { runIncident } from "../server/game/incidents.js";
import { GameSession, inheritedGraph, applyCard, shiftParams, mulberry32 } from "../server/game/session.js";
import { createAppServer } from "../server/index.js";

const LEVEL_IDS = Object.keys(GAME_LEVELS);

/* ---------------------------------------------------------------- bots */

/** Reads the radar and installs the counters for the nearest unfixed incident, cheapest set first. */
function perfectBot(s) {
  const pending = s.schedule.filter((e) => e.state === "pending").sort((a, b) => a.at - b.at);
  const wanted = [...new Set([...s.open.keys(), ...pending.map((e) => e.id)])];
  const busy = new Set(s.hand.filter((h) => h.state !== "ready" && h.state !== "cooldown").map((h) => h.card.id));
  for (const id of wanted) {
    const inc = s.incident(id);
    const missing = inc.counters.map((set) => set.filter((c) => !busy.has(c))).sort((a, b) => a.length - b.length)[0];
    if (!missing.length) continue;
    const h = s.hand.find((x) => x.card.id === missing[0]);
    if (h.state !== "ready") return;
    const target = h.card.targets.find((t) => s.graph.nodes.some((n) => n.id === t));
    if (!target) continue; // prerequisite component not on the board yet
    s.play(h.card.id, target);
    return; // one decision per tick; wait for points if it could not be afforded
  }
  // Nothing urgent: finish the reference architecture for the architect bonus.
  const rest = s.hand.find((h) => h.state === "ready" && h.card.kind !== "decoy" && h.card.targets.some((t) => s.graph.nodes.some((n) => n.id === t)));
  if (rest) s.play(rest.card.id, rest.card.targets.find((t) => s.graph.nodes.some((n) => n.id === t)));
}

/** Never looks ahead: waits for the page, buys the runbook, then installs what it says. */
function reactiveBot(s) {
  for (const id of s.open.keys()) {
    const hint = s.hint(id);
    for (const c of hint.cards) {
      const h = s.hand.find((x) => x.card.id === c.id);
      const target = h.card.targets.find((t) => s.graph.nodes.some((n) => n.id === t));
      if (h.state === "ready" && target) s.play(c.id, target);
    }
  }
}

function runShift(opts, bot = null) {
  const s = new GameSession(opts);
  let guard = 0;
  while (!s.over && guard++ < 2000) {
    if (bot) bot(s);
    s.step();
  }
  assert.ok(s.over, "shift must terminate");
  return s;
}

/* ---------------------------------------------------------------- content integrity */

test("rotation covers all 12 basis vectors exactly once", () => {
  const ids = ROTATION.flatMap((t) => t.levels);
  assert.equal(ids.length, 12);
  assert.deepEqual([...ids].sort(), [...LEVEL_IDS].sort());
  for (const id of ids) assert.equal(getLevel(id).id, id);
});

test("every card targets real nodes and every incident names real cards", () => {
  for (const [id, def] of Object.entries(GAME_LEVELS)) {
    const level = getLevel(id);
    const full = inheritedGraph(level);
    for (const c of def.cards) applyCard(full, level, c.id);
    const nodeIds = new Set(full.nodes.map((n) => n.id));
    const cardIds = new Set(def.cards.map((c) => c.id));
    assert.equal(cardIds.size, def.cards.length, `${id}: duplicate card ids`);
    assert.ok(def.cards.filter((c) => c.kind === "decoy").length >= 2, `${id}: needs decoys`);
    for (const c of def.cards) {
      assert.ok(c.name && c.mono && c.blurb && c.teach, `${id}/${c.id}: copy`);
      if (c.targets !== "*") for (const t of c.targets) assert.ok(nodeIds.has(t), `${id}/${c.id}: target ${t}`);
    }
    for (const inc of def.incidents) {
      assert.ok(nodeIds.has(inc.strike), `${id}/${inc.id}: strike node`);
      if (inc.fault) assert.ok(nodeIds.has(inc.fault.node), `${id}/${inc.id}: fault node`);
      for (const set of inc.counters) for (const c of set) assert.ok(cardIds.has(c), `${id}/${inc.id}: counter ${c}`);
    }
    // every non-decoy, non-bonus card must matter to at least one incident
    const used = new Set(def.incidents.flatMap((i) => i.counters.flat()));
    for (const c of def.cards) if (c.kind !== "decoy" && !c.bonus) assert.ok(used.has(c.id), `${id}/${c.id}: card counters nothing`);
  }
});

test("the engine agrees with every listed counter: naive breaches, each counter set defends, and each set is minimal", () => {
  for (const [id, def] of Object.entries(GAME_LEVELS)) {
    const level = getLevel(id);
    for (const inc of def.incidents) {
      assert.equal(runIncident(id, inc, inheritedGraph(level)).passed, false, `${id}/${inc.id}: naive architecture must breach`);
      for (const set of inc.counters) {
        const g = inheritedGraph(level);
        for (const c of set) applyCard(g, level, c);
        const res = runIncident(id, inc, g);
        assert.equal(res.passed, true, `${id}/${inc.id}: ${set.join("+")} must defend (${res.summary})`);
        assert.ok(res.traces.length > 0, `${id}/${inc.id}: attack must leave traces to animate`);
        for (const drop of set) {
          if (set.length === 1) continue;
          const g2 = inheritedGraph(level);
          for (const c of set) if (c !== drop) applyCard(g2, level, c);
          assert.equal(runIncident(id, inc, g2).passed, false, `${id}/${inc.id}: ${set.join("+")} without ${drop} must still breach`);
        }
      }
    }
  }
});

test("decoys never defend anything", () => {
  for (const [id, def] of Object.entries(GAME_LEVELS)) {
    const level = getLevel(id);
    const g = inheritedGraph(level);
    for (const c of def.cards.filter((c) => c.kind === "decoy")) applyCard(g, level, c.id);
    for (const inc of def.incidents) assert.equal(runIncident(id, inc, g).passed, false, `${id}/${inc.id}`);
  }
  assert.ok(Object.values(DECOYS).every((d) => d.roast));
});

test("ambient traffic is healthy on the naive architecture and stays healthy as every patch lands", () => {
  for (const [id, def] of Object.entries(GAME_LEVELS)) {
    const s = new GameSession({ levelId: id, difficulty: "junior", seed: 11 });
    s.schedule.forEach((e) => (e.at = 10_000)); // no chaos: this is the control run
    s.total = 400;
    s.params.income = 5;
    s.params.energyCap = 99;
    let i = 0;
    while (!s.over) {
      const h = s.hand.find((x) => x.state === "ready" && x.card.kind !== "decoy" && x.card.targets.some((t) => s.graph.nodes.some((n) => n.id === t)));
      if (h && i++ % 12 === 0) s.play(h.card.id, h.card.targets.find((t) => s.graph.nodes.some((n) => n.id === t)));
      s.step();
    }
    assert.equal(s.stats.failed, 0, `${id}: ${s.stats.failed} ambient failures with no chaos`);
    assert.ok(s.stats.served + s.stats.shed > 550, `${id}: handled ${s.stats.served + s.stats.shed}`);
    assert.ok(s.stats.served > 400, `${id}: served ${s.stats.served} (shed ${s.stats.shed})`);
    assert.equal(s.over.architect, true, `${id}: full reference installed`);
  }
});

/* ---------------------------------------------------------------- session rules */

test("a wrong drop costs time, not points; a right drop costs points and rolls out over time", () => {
  const s = new GameSession({ levelId: "07-job-scheduler", difficulty: "senior", seed: 1 });
  const before = s.energy;
  const wrong = s.play("dlq", "api");
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, "wrong_target");
  assert.match(wrong.tip, /Queue/);
  assert.equal(s.energy, before);
  assert.equal(s.play("dlq", "q").reason, "cooldown");
  for (let i = 0; i < 5; i++) s.step();
  const right = s.play("dlq", "q");
  assert.equal(right.ok, true);
  assert.ok(s.energy < before + 5 * s.params.income);
  assert.equal(s.graph.nodes.find((n) => n.id === "q").config.dlqEnabled, false, "not live until the rollout finishes");
  while (s.hand.find((h) => h.card.id === "dlq").state === "deploying") s.step();
  assert.equal(s.graph.nodes.find((n) => n.id === "q").config.dlqEnabled, true);
  assert.equal(s.runtime.graph.nodes.find((n) => n.id === "q").config.dlqEnabled, true, "live runtime picked the patch up");
  assert.equal(s.play("fair", "q").reason, "energy");
  s.close();
});

test("component cards add real nodes and wires to the live architecture", () => {
  const s = new GameSession({ levelId: "12-versioned-pastebin", difficulty: "junior", seed: 3 });
  s.energy = 16;
  assert.equal(s.play("addr", "api").reason, "wrong_target", "content addressing needs the blob store first");
  s.play("blob", "api");
  for (let i = 0; i < 8; i++) s.step();
  assert.ok(s.graph.nodes.some((n) => n.id === "s3"));
  assert.ok(s.graph.edges.some((e) => e.from === "api" && e.to === "s3"));
  assert.ok(s.runtime.storageNodes.has("s3"));
  assert.equal(s.view().graphRev, 2);
  s.close();
});

test("an unanswered breach burns budget until the fix ships, then is marked mitigated with an MTTR", () => {
  const s = new GameSession({ levelId: "08-rate-limiter", difficulty: "senior", seed: 5 });
  const first = s.schedule[0];
  while (s.tick < first.at) s.step();
  assert.equal(first.state, "breached");
  assert.ok(s.open.has(first.id));
  const afterHit = s.budget;
  assert.ok(afterHit < 100);
  for (let i = 0; i < 6; i++) s.step();
  assert.ok(s.budget < afterHit, "open incident keeps burning");
  const hint = s.hint(first.id);
  assert.equal(hint.ok, true);
  assert.ok(hint.cards.length >= 1);
  assert.equal(s.stats.hints, 1);
  s.energy = 16;
  for (const c of hint.cards) assert.equal(s.play(c.id, c.targets[0]).ok, true);
  let mitigated = null;
  for (let i = 0; i < 12 && !mitigated; i++) mitigated = s.step().find((e) => e.t === "mitigated");
  assert.ok(mitigated, "deploying the hinted patch closes the incident");
  assert.equal(first.state, "mitigated");
  assert.ok(first.mttr > 0);
  assert.equal(s.open.size, 0);
  const steady = s.budget;
  s.step();
  assert.equal(s.budget, steady, "burn stops once mitigated");
  s.close();
});

test("the radar hides far-off incidents and reveals them inside the lead window", () => {
  const s = new GameSession({ levelId: "17-distributed-cache-routing", difficulty: "staff", seed: 9 });
  const v0 = s.view();
  assert.ok(v0.timeline.some((e) => e.hidden), "later strikes are unknown blips");
  assert.ok(v0.timeline.filter((e) => e.hidden).every((e) => !e.name && !e.id));
  const firstAt = s.schedule[0].at;
  while (s.tick < firstAt - 2) s.step();
  const seen = s.view().timeline[0];
  assert.equal(seen.hidden, undefined);
  assert.equal(seen.intel, s.incident(seen.id).terse, "staff gets the terse page");
  assert.ok(!s.view().hand.some((h) => h.kind === "decoy"), "decoys are not labelled in hand");
  assert.ok(s.view().hand.every((h) => h.targets === null), "no drop-target assist above Shadow");
  const shadow = new GameSession({ levelId: "17-distributed-cache-routing", difficulty: "junior", seed: 9 });
  assert.ok(shadow.view().hand.every((h) => Array.isArray(h.targets) && h.targets.length >= 1), "on Shadow every card — decoys included — shows a drop target, so decoys have no tell");
  shadow.close();
  s.close();
});

test("same seed, same shift", () => {
  const a = runShift({ levelId: "10-corpus-search", difficulty: "senior", seed: 4242 }, perfectBot);
  const b = runShift({ levelId: "10-corpus-search", difficulty: "senior", seed: 4242 }, perfectBot);
  assert.deepEqual(a.schedule.map((e) => [e.key, e.at, e.state]), b.schedule.map((e) => [e.key, e.at, e.state]));
  assert.equal(a.over.score, b.over.score);
  const rng = mulberry32(1);
  assert.notEqual(rng(), rng());
});

test("perks are pure parameter modifiers", () => {
  const base = shiftParams("senior");
  for (const id of Object.keys(PERKS)) {
    const p = shiftParams("senior", [id]);
    assert.notDeepEqual(p, base, `${id} changes something`);
  }
  assert.ok(shiftParams("senior", ["canary"]).deployMult < 1);
  assert.ok(shiftParams("staff").burn > shiftParams("junior").burn);
  assert.deepEqual(Object.keys(DIFFICULTIES), ["junior", "senior", "staff"]);
});

/* ---------------------------------------------------------------- bad deploys: side effects, rollback, fleets */

/** A shift with the chaos switched off, so anything that goes wrong is the bad deploy's doing. */
function quietShift(levelId, seed = 3) {
  const s = new GameSession({ levelId, difficulty: "junior", seed });
  s.schedule.forEach((e) => (e.at = 1e6));
  s.total = 1e6;
  s.stormAt = 1e6;
  s.energy = 16;
  s.params.energyCap = 999; // uncapped, so income differences stay measurable
  return s;
}
function run(s, ticks) {
  const events = [];
  for (let i = 0; i < ticks; i++) events.push(...s.step());
  return events;
}
function deployDecoy(levelId, decoyId, nodeId = null) {
  const s = quietShift(levelId);
  const target = nodeId || s.view().hand.find((h) => h.id === decoyId).targets[0];
  assert.equal(s.play(decoyId, target).ok, true);
  const events = run(s, s.hand.find((h) => h.card.id === decoyId).card.deploy);
  assert.equal(s.hand.find((h) => h.card.id === decoyId).state, "installed");
  return { s, target, events };
}

test("every decoy visibly backfires where Shadow points it, and production fully recovers after a rollback", () => {
  for (const [id, def] of Object.entries(GAME_LEVELS)) {
    const control = quietShift(id);
    run(control, 120);
    assert.equal(control.stats.failed + control.stats.slow + control.stats.dupes, 0, `${id}: the control shift is clean`);
    const controlEnergy = control.energy;
    control.close();
    for (const d of def.cards.filter((c) => c.kind === "decoy")) {
      assert.ok(d.effect && d.side && d.effect.tag, `${d.id}: has a side effect`);
      const { s, target, events } = deployDecoy(id, d.id);
      assert.match(events.find((e) => e.t === "deployed").side, /\S/, `${id}/${d.id}: the deploy event says what it broke`);
      run(s, 120);
      const harm = s.stats.failed + s.stats.slow + s.stats.dupes;
      assert.ok(harm > 0 || s.drag() < 1, `${id}/${d.id}@${target}: must hurt (failed ${s.stats.failed}, slow ${s.stats.slow}, dupes ${s.stats.dupes}, drag ${s.drag()})`);
      assert.ok(s.energy < controlEnergy, `${id}/${d.id}: costs deploy points (${s.energy.toFixed(1)} vs ${controlEnergy.toFixed(1)})`);
      assert.ok(s.budget === 100, `${id}/${d.id}: a bad deploy never touches the error budget on its own`);
      assert.equal(s.view().nodes[target].tag, d.effect.tag, `${id}/${d.id}: the component is tagged on the board`);
      assert.equal(s.view().bad[0].id, d.id);

      assert.equal(s.rollback(d.id).ok, true);
      const rb = run(s, 4);
      assert.ok(rb.some((e) => e.t === "rolledback" && e.cardId === d.id), `${id}/${d.id}: rollback lands`);
      run(s, 30); // let queues drain and the health average recover
      const before = { ...s.stats };
      run(s, 60);
      assert.deepEqual([s.stats.failed - before.failed, s.stats.slow - before.slow, s.stats.dupes - before.dupes], [0, 0, 0], `${id}/${d.id}@${target}: clean after rollback`);
      assert.equal(s.drag(), 1);
      assert.equal(s.view().nodes[target].tag, "");
      assert.deepEqual(s.runtime.getFault(target), { crashed: false, latencyMs: 0, pausedMs: 0, dropRate: 0, partitioned: false });
      assert.ok(s.health > 0.97, `${id}/${d.id}: health back to ${s.health.toFixed(2)}`);
      s.close();
    }
  }
});

test("each decoy's signature side effect", () => {
  // Raise the Timeout / One Big Lock: a real latency fault on the component, paid by every request through it.
  for (const [decoy, ms] of [["raise_timeout", 280], ["global_mutex", 180]]) {
    const { s, target } = deployDecoy("08-rate-limiter", decoy, "api");
    const ev = run(s, 4);
    assert.equal(s.runtime.getFault(target).latencyMs, ms);
    const traces = ev.filter((e) => e.t === "traffic").flatMap((e) => e.traces).filter((t) => t.hops.some((h) => h.t === "api"));
    assert.ok(traces.length > 0 && traces.every((t) => t.k === "slow" && t.ms >= ms), `${decoy}: every request through the API crawls`);
    s.close();
  }
  // Add More Logging: latency plus DEBUG spam built from real hops.
  {
    const { s } = deployDecoy("20-multi-tenant-authz", "more_logging", "api");
    const logs = run(s, 10).filter((e) => e.t === "log");
    assert.ok(logs.length >= 4);
    assert.match(logs[0].line, /^DEBUG \[AuthZ API\] /);
    assert.equal(s.runtime.getFault("api").latencyMs, 120);
    s.close();
  }
  // Restart Everything: the component flaps right at deploy, then again on a loop.
  {
    const { s, events } = deployDecoy("21-durable-workflows", "restart_all", "w");
    assert.ok(events.some((e) => e.t === "decoy" && e.phase === "down" && e.nodeId === "w"), "goes down the moment it deploys");
    assert.equal(s.runtime.getFault("w").crashed, true);
    const failedDuring = s.stats.failed;
    assert.ok(failedDuring > 0, "live traffic drops during the restart");
    const ev = run(s, 8);
    assert.ok(ev.some((e) => e.t === "decoy" && e.phase === "down_end"));
    assert.equal(s.runtime.getFault("w").crashed, false, "comes back by itself");
    const again = run(s, 44);
    assert.ok(again.some((e) => e.t === "decoy" && e.phase === "down"), "and restarts again later");
    s.close();
  }
  // Bigger Box: upkeep drag and a cloud bill, no reliability change.
  {
    const { s } = deployDecoy("07-job-scheduler", "bigger_box", "w1");
    assert.equal(s.view().drag, 0.85);
    const bills = run(s, 61).filter((e) => e.t === "bill");
    assert.equal(bills.length, 2);
    assert.match(bills[0].text, /CLOUD BILL · Worker 1 .*\$[\d,]+\/mo/);
    assert.equal(s.stats.failed + s.stats.slow, 0);
    s.close();
  }
  // Nightly Cleanup Cron: a periodic latency spike that fixes nothing.
  {
    const { s } = deployDecoy("12-versioned-pastebin", "cron_cleanup", "db");
    const ev = run(s, 60);
    const phases = ev.filter((e) => e.t === "decoy").map((e) => e.phase);
    assert.deepEqual(phases.slice(0, 4), ["cron", "cron_end", "cron", "cron_end"]);
    assert.ok(s.stats.slow > 0);
    assert.equal(s.runtime.getFault("db").latencyMs, 0, "quiet between runs");
    s.close();
  }
  // Sticky Sessions: more traffic on a hot node.
  {
    const quiet = quietShift("11-chat-delivery");
    const base = run(quiet, 20).filter((e) => e.t === "traffic").reduce((a, e) => a + e.traces.length, 0);
    quiet.close();
    const { s } = deployDecoy("11-chat-delivery", "sticky_sessions", "gw");
    const hot = run(s, 20).filter((e) => e.t === "traffic").reduce((a, e) => a + e.traces.length, 0);
    assert.equal(hot, base + 20, "one extra request every tick");
    assert.equal(s.runtime.getFault("gw").latencyMs, 150);
    s.close();
  }
});

test("Blind Retries really re-sends: duplicate writes until the service is idempotent, then harmless", () => {
  const { s } = deployDecoy("11-chat-delivery", "blind_retries", "cli");
  const ev = run(s, 20);
  const traces = ev.filter((e) => e.t === "traffic").flatMap((e) => e.traces);
  assert.ok(traces.filter((t) => t.k === "dupe").length >= 20, "every retry is stored as a second message");
  const rows = s.runtime.sqliteNodes.get("db").get("SELECT COUNT(*) AS c, COUNT(DISTINCT client_msg_id) AS d FROM messages").row;
  assert.ok(rows.c > rows.d, `real duplicate rows in SQLite (${rows.c} rows, ${rows.d} distinct ids)`);
  assert.ok(s.health < 0.7, "income is choked");

  s.energy = 16;
  s.play("dedup", "svc");
  run(s, 8);
  const before = s.stats.dupes;
  const after = run(s, 20).filter((e) => e.t === "traffic").flatMap((e) => e.traces);
  assert.equal(s.stats.dupes, before, "Client Msg-ID Dedup turns the retries into no-ops");
  assert.ok(after.some((t) => t.k === "retry"), "the retries still fly — they just stop hurting");
  s.close();

  // On a non-idempotent write path the duplicate is an outright failure, and failures are retried harder.
  const jobs = deployDecoy("07-job-scheduler", "blind_retries", "cli").s;
  const jt = run(jobs, 10).filter((e) => e.t === "traffic").flatMap((e) => e.traces);
  assert.ok(jt.some((t) => t.k === "fail" && t.s === 409), "the retried submit collides with the original");
  assert.equal(jt.filter((t) => t.k === "fail").length, jt.filter((t) => t.k === "ok").length, "a request that succeeds is re-sent exactly once");
  jobs.liveFaults.set("test", { node: "w1", patch: { crashed: true }, until: Infinity }); // now make the originals fail
  const storm = run(jobs, 4).filter((e) => e.t === "traffic");
  assert.ok(storm.every((e) => e.traces.length >= 4 && e.traces.every((t) => t.k === "fail")), "a request that fails is re-sent three more times");
  jobs.close();
});

test("rollback is for bad deploys only, takes a moment, and is recorded in the post-mortem", () => {
  const s = quietShift("08-rate-limiter");
  assert.equal(s.rollback("raise_timeout").reason, "ready", "nothing to roll back before it ships");
  s.play("failopen", "gw1");
  s.play("raise_timeout", "gw1");
  run(s, 7);
  assert.equal(s.rollback("failopen").reason, "not_a_bad_deploy", "real patches stay shipped");
  assert.equal(s.rollback("nope").reason, "unknown_card");
  const hand = () => Object.fromEntries(s.view().hand.map((h) => [h.id, h]));
  assert.equal(hand().raise_timeout.kind, "decoy", "revealed as a bad idea once it is live");
  assert.equal(hand().global_mutex.kind, "pattern", "the other decoy still has no tell");

  const scoreBefore = s.raw;
  assert.equal(s.rollback("raise_timeout").ok, true);
  assert.equal(hand().raise_timeout.state, "reverting");
  assert.equal(s.rollback("raise_timeout").reason, "reverting");
  assert.equal(s.runtime.getFault("gw1").latencyMs, 280, "still hurting until the rollback lands");
  run(s, 1);
  assert.equal(s.runtime.getFault("gw1").latencyMs, 280);
  run(s, 3);
  assert.equal(hand().raise_timeout.state, "rolledback");
  assert.equal(s.runtime.getFault("gw1").latencyMs, 0);
  assert.deepEqual(s.view().bad, []);
  assert.equal(s.stats.rollbacks, 1);
  assert.ok(s.raw >= scoreBefore + 50, "a clean rollback is worth a little");
  assert.equal(s.play("raise_timeout", "gw1").reason, "rolledback", "a rolled-back card is gone for the shift");
  assert.equal(s.graph.nodes.find((n) => n.id === "gw1").config.failPolicy, "fail_open", "the real patch on the same component is untouched");

  s.total = s.tick + 1;
  run(s, 2);
  const d = s.over.deploys.find((x) => x.cardId === "raise_timeout");
  assert.equal(d.decoy, true);
  assert.ok(d.rolledBackAfter >= 3);
  assert.equal(s.over.cards.find((c) => c.id === "raise_timeout").installed, true, "still counts as learned for the runbook");
});

test("fleet patches show on every component they reconfigure", () => {
  // Structural: whatever a card changes, the board is told about.
  for (const [id, def] of Object.entries(GAME_LEVELS)) {
    const level = getLevel(id);
    for (const c of def.cards.filter((x) => x.kind !== "decoy")) {
      for (const drop of c.targets) {
        const g = inheritedGraph(level);
        for (const pre of def.cards) if (pre.kind === "component" && pre.id !== c.id) applyCard(g, level, pre.id); // prerequisites on the board
        if (!g.nodes.some((n) => n.id === drop)) continue;
        const before = new Map(g.nodes.map((n) => [n.id, JSON.stringify(n.config)]));
        applyCard(g, level, c.id);
        const changed = g.nodes.filter((n) => before.has(n.id) && before.get(n.id) !== JSON.stringify(n.config)).map((n) => n.id);
        const shown = new Set([drop, ...(c.fleet || [])]);
        for (const nodeId of changed) assert.ok(shown.has(nodeId), `${id}/${c.id} dropped on ${drop} reconfigures ${nodeId} but shows nothing there`);
        for (const nodeId of c.fleet || []) assert.ok(g.nodes.some((n) => n.id === nodeId), `${id}/${c.id}: fleet node ${nodeId} exists`);
      }
    }
  }
  // Mission 2: both gateways roll out and both get the badge, whichever one took the drop.
  const s = quietShift("08-rate-limiter");
  s.play("failopen", "gw2");
  const h = () => s.view().hand.find((x) => x.id === "failopen");
  assert.equal(h().state, "deploying");
  assert.deepEqual(h().nodeIds, ["gw2", "gw1"], "rollout ring on both gateways");
  const ev = run(s, 7);
  assert.deepEqual(ev.find((e) => e.t === "deployed").nodeIds, ["gw2", "gw1"]);
  assert.deepEqual(h().nodeIds, ["gw2", "gw1"], "installed pip on both gateways");
  assert.deepEqual(s.inspect("gw1").patches, ["Explicit Fail-Open"]);
  assert.deepEqual(s.inspect("gw2").patches, ["Explicit Fail-Open"]);
  s.energy = 16;
  s.play("lua", "cache");
  run(s, 7);
  assert.deepEqual(s.view().hand.find((x) => x.id === "lua").nodeIds, ["cache", "gw1", "gw2"]);
  assert.deepEqual(s.inspect("gw1").patches.sort(), ["Atomic Lua Bucket", "Explicit Fail-Open"]);
  s.close();
});

/* ---------------------------------------------------------------- playability (bots) */

test("doing nothing gets you paged out on every service", () => {
  for (const id of LEVEL_IDS) {
    const s = runShift({ levelId: id, difficulty: "senior", seed: 7 });
    assert.equal(s.over.outcome, "paged_out", `${id}: idle engineer must lose (budget ${s.over.budget})`);
    assert.equal(s.over.rank, "F");
  }
});

test("an engineer who reads the radar can run a flawless shift on every service and difficulty", () => {
  for (const id of LEVEL_IDS) {
    for (const difficulty of ["junior", "senior", "staff"]) {
      for (const seed of [1, 2, 3]) {
        const s = runShift({ levelId: id, difficulty, seed }, perfectBot);
        assert.equal(s.over.outcome, "survived", `${id}/${difficulty}/${seed}`);
        assert.equal(s.over.rank, "S", `${id}/${difficulty}/${seed}: rank ${s.over.rank}, breaches ${s.over.stats.breached}, budget ${s.over.budget}`);
        assert.equal(s.over.architect, true, `${id}/${difficulty}/${seed}: architect bonus reachable`);
        assert.equal(s.over.stats.failed, 0, `${id}/${difficulty}/${seed}: no failed traffic on a flawless shift`);
      }
    }
  }
});

test("a purely reactive engineer survives on Primary — bruised, never flawless", () => {
  for (const id of LEVEL_IDS) {
    const s = runShift({ levelId: id, difficulty: "senior", seed: 21 }, reactiveBot);
    assert.equal(s.over.outcome, "survived", `${id}: reactive play should survive (budget ${s.over.budget})`);
    assert.notEqual(s.over.rank, "S", id);
    assert.ok(s.over.stats.mitigated >= 1, id);
    assert.ok(s.over.budget < 100, id);
  }
});

/* ---------------------------------------------------------------- HTTP surface */

async function withServer(fn) {
  const server = createAppServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  try {
    await fn({ base, post });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("HTTP: catalog, start, step, play, inspect, hint, quit", async () => {
  await withServer(async ({ base, post }) => {
    const cat = await (await fetch(`${base}/api/game/catalog`)).json();
    assert.equal(Object.keys(cat.levels).length, 12);
    assert.equal(cat.rotation.length, 3);
    assert.ok(cat.perks.length >= 8);
    assert.ok(cat.levels["07-job-scheduler"].graph.nodes.length >= 5);

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /KNOW CAP/);
    assert.equal((await fetch(`${base}/studio.html`)).status, 200, "the whiteboard studio is still served");

    assert.equal((await post("/api/game/start", { levelId: "nope" })).status, 400);
    assert.equal((await post("/api/game/start", { levelId: "07-job-scheduler", difficulty: "godmode" })).status, 400);
    const started = await post("/api/game/start", { levelId: "07-job-scheduler", difficulty: "junior", seed: 99 });
    assert.equal(started.status, 200);
    const sid = started.json.state.sid;
    assert.equal(started.json.state.tick, 0);
    assert.equal(started.json.graph.nodes.length, 5);
    assert.ok(started.json.state.hand.some((h) => Array.isArray(h.targets)), "Shadow difficulty exposes drop targets");

    const stepped = await post("/api/game/step", { sid, steps: 3 });
    assert.equal(stepped.json.state.tick, 3);
    const traffic = stepped.json.events.filter((e) => e.t === "traffic");
    assert.equal(traffic.length, 3);
    assert.ok(traffic[0].traces[0].hops.length >= 3, "real hop-by-hop traces reach the client");

    const play = await post("/api/game/play", { sid, cardId: "dlq", nodeId: "q" });
    assert.equal(play.json.result.ok, true);
    assert.equal(play.json.state.hand.find((h) => h.id === "dlq").state, "deploying");
    let sawGraph = false;
    for (let i = 0; i < 8 && !sawGraph; i++) sawGraph = (await post("/api/game/step", { sid })).json.events.some((e) => e.t === "graph");
    assert.ok(sawGraph);

    const insp = await (await fetch(`${base}/api/game/inspect?sid=${sid}&nodeId=db`)).json();
    assert.equal(insp.ok, true);
    assert.ok(insp.tables.find((t) => t.name === "jobs").rowCount > 0, "inspector shows live SQLite rows");
    const qInsp = await (await fetch(`${base}/api/game/inspect?sid=${sid}&nodeId=q`)).json();
    assert.deepEqual(qInsp.patches, ["Dead-Letter Queue"]);
    assert.equal(qInsp.config.dlqEnabled, true);

    assert.equal((await post("/api/game/hint", { sid, incidentId: "crash_worker" })).json.result.ok, false, "no runbook for an incident that is not open");

    // ship a bad idea over HTTP, watch it hurt, roll it back
    for (let i = 0; i < 12; i++) await post("/api/game/step", { sid });
    assert.equal((await post("/api/game/play", { sid, cardId: "bigger_box", nodeId: "w1" })).json.result.ok, true);
    let live = null;
    for (let i = 0; i < 10 && !live; i++) live = (await post("/api/game/step", { sid })).json.events.find((e) => e.t === "deployed" && e.decoy);
    assert.match(live.side, /Cloud bill/);
    assert.equal((await post("/api/game/rollback", { sid, cardId: "dlq" })).json.result.reason, "not_a_bad_deploy");
    const rb = await post("/api/game/rollback", { sid, cardId: "bigger_box" });
    assert.equal(rb.json.result.ok, true);
    assert.equal(rb.json.state.bad[0].state, "reverting");
    let rolled = false;
    for (let i = 0; i < 5 && !rolled; i++) rolled = (await post("/api/game/step", { sid })).json.events.some((e) => e.t === "rolledback");
    assert.ok(rolled);

    assert.equal((await post("/api/game/quit", { sid })).status, 200);
    assert.equal((await post("/api/game/step", { sid })).status, 410);
    assert.equal((await post("/api/game/step", { sid: "shift_missing" })).status, 410);
  });
});

test("HTTP: a full shift can be played to its post-mortem", async () => {
  await withServer(async ({ post }) => {
    const started = await post("/api/game/start", { levelId: "19-metering-metrics-pipeline", difficulty: "senior", seed: 5, perks: ["canary", "bogus"] });
    const sid = started.json.state.sid;
    assert.deepEqual(started.json.state.perks, ["canary"]);
    let state = started.json.state;
    let report = null;
    const order = ["idem", "uniq", "ledger", "log"];
    const where = { idem: "api", uniq: "db", ledger: "api", log: "api" };
    for (let i = 0; i < 400 && !report; i++) {
      const next = order.find((id) => state.hand.find((h) => h.id === id).state === "ready");
      if (next && state.energy >= state.hand.find((h) => h.id === next).cost) await post("/api/game/play", { sid, cardId: next, nodeId: where[next] });
      const r = await post("/api/game/step", { sid, steps: 4 });
      state = r.json.state;
      report = r.json.events.find((e) => e.t === "end")?.report || null;
    }
    assert.ok(report, "shift ended");
    assert.equal(report.outcome, "survived");
    assert.equal(report.rank, "S");
    assert.equal(report.architect, true);
    assert.equal(report.incidents.length, 2);
    assert.ok(report.incidents.every((i) => i.main === "defended" && i.storm === "defended"));
    assert.ok(report.score > 3000);
    const bonusLog = report.cards.find((c) => c.id === "log");
    assert.ok(bonusLog && bonusLog.bonus && bonusLog.installed && bonusLog.teach, "bonus Partitioned Log card is reported in post-mortem payload");
  });
});

test("Chaos Week SLA Pacts and Risk Perks stack multipliers, enforce noHints, and spawn rollbackable inherited tech debt", async () => {
  // All modifiers and risk perks mutate parameters and increase scoreMult
  const base = shiftParams("senior", [], []);
  for (const m of Object.values(MODIFIERS)) {
    const modded = shiftParams("senior", [], [m.id]);
    assert.ok(modded.scoreMult > base.scoreMult, `modifier ${m.id} must raise scoreMult`);
  }
  const riskyPerks = Object.values(PERKS).filter((p) => p.risk);
  assert.ok(riskyPerks.length >= 5, "at least 5 risk/multiplier perks available");
  for (const p of riskyPerks) {
    const modded = shiftParams("senior", [p.id], []);
    assert.ok(modded.scoreMult > base.scoreMult, `risk perk ${p.id} must raise scoreMult`);
  }

  // Stacking multiple SLA Pacts + risk perk multiplies cleanly
  const stacked = shiftParams("staff", ["glass_cannon"], ["black_friday", "five_nines", "pager_fog"]);
  assert.ok(stacked.scoreMult > 6.5, `stacked multiplier expected > 6.5, got ${stacked.scoreMult}`);
  assert.equal(stacked.noHints, true);
  assert.equal(stacked.healBetween, 5);

  // Blind Pager / Burn the Wiki blocks hints even when an incident is open
  const fogSession = new GameSession({ levelId: "07-job-scheduler", difficulty: "senior", seed: 11, modifiers: ["pager_fog"] });
  try {
    for (let i = 0; i < 45 && fogSession.open.size === 0; i++) fogSession.step();
    const openId = [...fogSession.open.keys()][0];
    assert.ok(openId, "an incident opened");
    const h = fogSession.hint(openId);
    assert.equal(h.ok, false);
    assert.equal(h.reason, "no_hints");
  } finally {
    fogSession.close();
  }

  // Inherited Tech Debt spawns a live bad deploy at tick 0 that can be rolled back
  const debtSession = new GameSession({ levelId: "08-rate-limiter", difficulty: "senior", seed: 22, modifiers: ["legacy_debt"] });
  try {
    const v0 = debtSession.view();
    assert.equal(v0.bad.length, 1, "one bad deploy is already live at tick 0");
    assert.ok(v0.scoreMult > base.scoreMult);
    const rb = debtSession.rollback(v0.bad[0].id);
    assert.equal(rb.ok, true);
    for (let i = 0; i < 4; i++) debtSession.step();
    assert.equal(debtSession.view().bad.length, 0, "inherited bad deploy cleared after rollback");
  } finally {
    debtSession.close();
  }

  // HTTP /api/game/catalog & /api/game/start wire modifiers end-to-end
  await withServer(async ({ base: url, post }) => {
    const cat = await (await fetch(`${url}/api/game/catalog`)).json();
    assert.equal(cat.modifiers.length, Object.keys(MODIFIERS).length);
    assert.ok(cat.perks.some((p) => p.risk && p.mult > 1));
    const started = await post("/api/game/start", {
      levelId: "07-job-scheduler",
      difficulty: "senior",
      perks: ["double_storm"],
      modifiers: ["black_friday", "legacy_debt"],
      seed: 3,
    });
    assert.equal(started.status, 200);
    assert.deepEqual(started.json.state.modifiers, ["black_friday", "legacy_debt"]);
    assert.equal(started.json.state.bad.length, 1);
    assert.ok(started.json.state.scoreMult > 3.5);
  });
});

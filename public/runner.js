import { esc, richText, highlightSql, validateDraft, buildCurl, statusClass } from "./util.js";
import { icon } from "./icons.js";
import { whyItWorks, nudgesForChallenge, KIND_LABELS } from "./learn.js";
import { formatClock } from "./closedbook.js";

const stars = (n) => `<span class="stars" aria-label="${n} of 3 stars">${"★".repeat(n)}<span class="stars-off">${"★".repeat(3 - n)}</span></span>`;

// ============================================================================ Mission tab

const LOOP_STEPS = [
  { key: "send", label: "Send", tip: "Fire a live request and watch it travel" },
  { key: "break", label: "Break", tip: "Crash or slow a component in the Chaos Lab" },
  { key: "fix", label: "Fix", tip: "Rewire or reconfigure the design" },
  { key: "run", label: "Run", tip: "Run the challenge suite" },
];

/**
 * Send → Break → Fix → Run is a progression, not four independent flags: reaching a later step
 * implies the earlier ones, so the chips can never show an illogical mix of ticks.
 * Returns the number of completed steps (0–4).
 */
export function loopProgress(loop = {}) {
  let reached = 0;
  LOOP_STEPS.forEach((s, i) => {
    if (loop[s.key]) reached = i + 1;
  });
  return reached;
}

// ---- Closed-Book Mode: 15:00 drill timer pill + API & schema contract card

function drillPillHtml(drill) {
  const done = drill.remaining <= 0;
  return `<div class="drill-pill ${drill.running ? "is-running" : ""} ${done ? "is-done" : ""}" data-drill-pill role="timer" aria-label="15-minute closed-book drill timer" title="Classic closed-book drill: design the whole pattern from memory in 15 minutes">
    <span class="drill-dot" aria-hidden="true"></span>
    <span class="drill-time" data-drill-time>${formatClock(drill.remaining)}</span>
    <button type="button" data-drill="toggle" aria-label="${drill.running ? "Pause the drill timer" : "Start the drill timer"}" title="${drill.running ? "Pause" : "Start"}" ${done ? "disabled" : ""}>${icon(drill.running ? "pause" : "play", 11)}</button>
    <button type="button" data-drill="reset" aria-label="Reset the drill timer to 15:00" title="Reset to 15:00">${icon("reset", 11)}</button>
  </div>`;
}

/** Tick the timer in place: no re-render, so scroll position and focus in Mission are untouched. */
export function updateDrillPill(container, drill) {
  const pill = container.querySelector("[data-drill-pill]");
  if (!pill) return false;
  pill.querySelector("[data-drill-time]").textContent = formatClock(drill.remaining);
  pill.classList.toggle("is-running", Boolean(drill.running));
  pill.classList.toggle("is-done", drill.remaining <= 0);
  pill.classList.toggle("is-low", drill.remaining > 0 && drill.remaining <= 60);
  return true;
}

function contractHtml(cb) {
  const { endpoints, stores } = cb.contract;
  const eps = endpoints
    .map(
      (e) => `<li><span class="method-tag m-${esc(e.method)}">${esc(e.method)}</span><code>${esc(e.path)}</code>${
        e.fields.length ? `<span class="contract-fields">${e.fields.map((f) => esc(f)).join(", ")}</span>` : ""
      }</li>`
    )
    .join("");
  const tables = stores
    .map(
      (st) => `<div class="mini-title">${esc(st.component)} tables</div><ul class="contract-list">${st.tables
        .map((t) => `<li><code class="contract-table">${esc(t.name)}</code><span class="contract-fields">${t.columns.map((c) => `${esc(c.name)}${c.pk ? " <em>PK</em>" : ""}`).join(", ")}</span></li>`)
        .join("")}</ul>`
    )
    .join("");
  return `<details class="contract-card" data-contract ${cb.contractOpen ? "open" : ""}>
    <summary><strong>API &amp; schema contract</strong><span class="contract-count">${endpoints.length} endpoint${endpoints.length === 1 ? "" : "s"} · ${stores.reduce((n, st) => n + st.tables.length, 0)} table${stores.reduce((n, st) => n + st.tables.length, 0) === 1 ? "" : "s"}</span></summary>
    <p class="contract-note">What your design must serve — not how to build it. A SQLite DB dropped from the rail arrives with these tables.</p>
    ${eps ? `<div class="mini-title">Endpoints</div><ul class="contract-list">${eps}</ul>` : ""}
    ${tables}
  </details>`;
}

function ladderHtml(ch, res, ctx, { focal = false } = {}) {
  const level = Math.max(1, ctx.reveals[ch.id] || 1);
  const { nudges, exact, total, settled } = nudgesForChallenge(ctx.diffs, res, ctx.level.id);
  const hasRef = Boolean(ctx.level.solutionGraph);

  const rung2 =
    level >= 2
      ? `<div class="rung is-open">
          <div class="rung-head"><span class="rung-n">1</span><strong>Nudge</strong><span class="rung-sub">diff vs reference${total ? ` · ${total} difference${total === 1 ? "" : "s"} in total` : ""}</span></div>
          ${
            nudges.length
              ? `${exact ? "" : `<p class="rung-note">${settled ? "The settings this challenge depends on already match the reference — what is left is structural:" : "No single difference maps to this challenge — these are the biggest gaps:"}</p>`}
                 <ul class="nudge-list">${nudges
                   .map(
                     (d, i) => `<li class="nudge nudge-${esc(d.kind)}">
                       <div class="nudge-text"><strong>${esc(d.title)}</strong><span>${richText(d.text)}</span></div>
                       ${d.locateId ? `<button type="button" class="btn btn-quiet btn-xs" data-locate="${esc(ch.id)}:${i}">${icon("target", 13)} Locate on canvas</button>` : `<span class="nudge-hint">Add it from the left rail</span>`}
                     </li>`
                   )
                   .join("")}</ul>`
              : `<p class="rung-note">${
                  !hasRef
                    ? "The sandbox has no reference design — build freely."
                    : settled
                    ? "Every setting this challenge depends on already matches the reference. Check that each component on its path is wired in the right direction and healthy (Heal all)."
                    : "Your graph already matches the reference structurally — check that every component is wired and healthy (Heal all)."
                }</p>`
          }
        </div>`
      : `<button type="button" class="rung rung-locked" data-reveal="${esc(ch.id)}:2"><span class="rung-n">1</span><strong>Reveal nudge</strong><span class="rung-sub">where to look, not what to set</span></button>`;

  const rung3 =
    level >= 3
      ? `<div class="rung is-open"><div class="rung-head"><span class="rung-n">2</span><strong>Exact fix</strong></div><p class="rung-fix">${richText(res.hint || "No specific fix recorded for this challenge.")}</p></div>`
      : `<button type="button" class="rung rung-locked" data-reveal="${esc(ch.id)}:3" ${level < 2 ? "disabled" : ""}><span class="rung-n">2</span><strong>Reveal exact fix</strong><span class="rung-sub">${level < 2 ? "try the nudge first" : "spells out the setting"}</span></button>`;

  // The focal failure (the "Next up" card above) already states what failed and owns the single
  // Watch-it-fail button: its challenge card goes straight to the hints instead of repeating both.
  // The failure summary is not a hint, so it carries a cross — hints are 1 / 2 on every card.
  const rung1 = focal
    ? ""
    : `<div class="rung is-open is-fail">
      <div class="rung-head"><span class="rung-n">${icon("cross", 10)}</span><strong>What failed</strong></div>
      <p class="rung-summary">${richText(res.summary)}</p>
      ${res.trace ? `<button type="button" class="btn btn-quiet btn-xs" data-watch-fail="${esc(ch.id)}">${icon("eye", 13)} Watch fail on canvas</button>` : ""}
    </div>`;
  return `<div class="ladder ${focal ? "is-focal" : ""}">
    ${rung1}${rung2}${rung3}
  </div>`;
}

export function renderMissionPane(ctx) {
  const { container, level, evaluation, loop, mastery } = ctx;
  if (!level) return;
  const evalMap = new Map((evaluation?.results || []).map((r) => [r.id, r]));
  ctx.evalMap = evalMap;
  const total = level.challenges.length;

  const reached = loopProgress(loop);
  const loopHtml = evaluation?.referencePreview
    ? ""
    : ctx.referencePreview
    ? `<div class="loop-note" role="note">${icon("book", 13)}<span><strong>Reference architecture preview</strong> — read how it is wired, then Reset or Blank to build your own.</span></div>`
    : `<ol class="loop-steps" aria-label="Learning loop: step ${Math.min(reached + 1, LOOP_STEPS.length)} of ${LOOP_STEPS.length}">${LOOP_STEPS.map(
        (s, i) => `<li><button type="button" class="loop-step ${i < reached ? "is-done" : i === reached ? "is-next" : ""}" data-loop="${s.key}" title="${esc(s.tip)}" ${i === reached ? 'aria-current="step"' : ""}>
      <span class="loop-n">${i < reached ? icon("check", 11) : i + 1}</span>${s.label}</button></li>`
      ).join(`<li class="loop-arrow" aria-hidden="true">→</li>`)}</ol>`;
  const cb = ctx.closedBook || null;

  let banner = "";
  if (ctx.staleNote) {
    // The graph changed since the last run: never leave a stale pass / victory on screen.
    banner = `<div class="score-bar is-stale" role="status">
      <span><strong>Edited — re-run challenges</strong><span class="score-sub">Last run: ${ctx.staleNote.passedCount}/${ctx.staleNote.totalCount} passed, on an earlier version of this design.</span></span>
      <button type="button" class="btn btn-quiet btn-xs" data-loop="run">Run <kbd>⌘↵</kbd></button></div>`;
  } else if (evaluation) {
    const xpLabel = evaluation.xpLabel || `${evaluation.xpEarned}/${level.xpReward} XP`;
    if (evaluation.referencePreview) {
      banner = `<div class="score-bar is-preview" role="status">
        <span><strong>Reference Preview · ${evaluation.passedCount}/${evaluation.totalCount} passed</strong>
          <span class="score-sub">No ★ or XP for the loaded reference. Study why it works, then Reset and build it yourself (⌘Z returns to your design).</span></span>
        <button type="button" class="btn btn-quiet btn-xs" data-reset-level>Reset</button></div>`;
    } else if (evaluation.allPassed && level.code.startsWith("P")) {
      const next = mastery.patterns.find((l) => l.id !== level.id && Number(ctx.progress[l.id]?.stars || 0) < 3);
      banner = `<div class="victory-banner">
        <div class="victory-text"><span class="victory-kicker">${stars(3)} ${esc(xpLabel)}</span>
          <strong>Pattern Mastered${next ? ` · Next: ${esc(next.code)}` : " · All 12 complete"}</strong>
          <span>${next ? esc(next.title) : `You are a ${esc(mastery.rank)}.`}</span></div>
        ${next ? `<button type="button" class="btn btn-solid btn-sm" data-next-level="${esc(next.id)}">Next: ${esc(next.code)} →</button>` : `<button type="button" class="btn btn-solid btn-sm" data-open-map>Pattern Map</button>`}
      </div>`;
    } else {
      banner = `<div class="score-bar ${evaluation.allPassed ? "is-pass" : ""}" id="score-bar">
        <span><strong>${evaluation.passedCount}/${evaluation.totalCount}</strong> passed</span>
        <span class="score-right">${stars(evaluation.stars)} <span class="xp-gain">${esc(xpLabel)}</span></span></div>`;
    }
    // Failure-first: ONE card that names the next thing to fix, right under the score. It is the
    // only place this run's failure sentence and its Watch-it-fail button appear.
    const firstFail = evaluation.results.find((r) => !r.passed);
    ctx.focalId = firstFail?.id || null;
    if (firstFail) {
      const failTitle = firstFail.title.replace(/^\d+\.\s*/, "");
      banner += `<div class="next-up-card" id="next-up-card">
        <strong class="next-up-title"><span class="next-up-kicker">Next up:</span> Fix “${esc(failTitle)}”</strong>
        <p class="next-up-why">${richText(firstFail.summary)}</p>
        <div class="btn-row">
          ${firstFail.trace ? `<button type="button" class="btn btn-solid btn-xs" data-watch-fail="${esc(firstFail.id)}">${icon("eye", 13)} Watch it fail</button>` : ""}
          <button type="button" class="btn btn-quiet btn-xs" data-jump-ch="${esc(firstFail.id)}">Hint ladder ↓</button>
        </div>
      </div>`;
    }
  }

  const cards = level.challenges
    .map((ch) => {
      const res = evalMap.get(ch.id);
      const state = res ? (res.passed ? "is-pass" : "is-fail") : "";
      const title = ch.title.replace(/^\d+\.\s*/, "");
      const n = (ch.title.match(/^(\d+)\./) || [])[1] || "";
      return `<article class="challenge-card ${state}" data-ch="${esc(ch.id)}">
        <header class="challenge-head">
          <span class="challenge-n">${res ? icon(res.passed ? "check" : "cross", 12) : esc(n)}</span>
          <h3 class="challenge-title">${esc(title)}</h3>
          <span class="kind-tag kind-${esc(ch.kind)}">${esc(KIND_LABELS[ch.kind] || ch.kind)}</span>
        </header>
        <p class="challenge-desc">${richText(ch.description)}</p>
        ${
          res
            ? res.passed
              ? `<p class="why-line"><strong>Why it works</strong> ${richText(whyItWorks(level.id, ch.id, res.summary))}</p>`
              : ladderHtml(ch, res, ctx, { focal: ch.id === ctx.focalId })
            : ""
        }
      </article>`;
    })
    .join("");

  const emptyHint =
    cb && cb.empty
      ? `<details class="blank-hint"><summary>Need a starting nudge?</summary><p>Start with <em>Client → API → SQLite</em>: drag them from the left rail, wire them from the port dots, then press <kbd>S</kbd> to send the first request.</p></details>`
      : "";

  container.innerHTML = `
    <div class="mission-top"><span class="kicker">${esc(level.code)} · ${esc(level.axis)}</span>${cb ? `<span class="mission-cb"><span class="cb-tag">Closed book</span>${drillPillHtml(cb.drill)}</span>` : ""}</div>
    <h2 class="pane-title">${esc(level.title)}</h2>
    <p class="pane-lede">${richText(level.prompt)}</p>

    <div class="invariant-card"><span class="invariant-kicker">Core invariant</span><p>${richText(level.invariant)}</p></div>
    ${cb ? contractHtml(cb) : ""}
    ${emptyHint}

    ${loopHtml}
    <div class="scale-chips">${(level.scaleNumbers || []).map((s) => `<span class="scale-chip">${richText(s)}</span>`).join("")}</div>

    ${banner}
    <div class="section-head mission-head"><span class="kicker">Challenges · ${evaluation ? `${evaluation.passedCount}/${total} passed${evaluation.referencePreview ? " (reference)" : ""}` : `${total} to pass`}</span>
      ${evaluation ? "" : `<span class="muted-note">Run with <kbd>⌘↵</kbd></span>`}</div>
    <div class="challenge-list">${cards}</div>
  `;

  container.querySelectorAll("[data-loop]").forEach((b) => b.addEventListener("click", () => ctx.onLoopStep(b.getAttribute("data-loop"))));
  container.querySelector("[data-next-level]")?.addEventListener("click", (ev) => ctx.onNextLevel(ev.currentTarget.getAttribute("data-next-level")));
  container.querySelector("[data-open-map]")?.addEventListener("click", () => ctx.onOpenMap());
  container.querySelector("[data-reset-level]")?.addEventListener("click", () => ctx.onResetLevel?.());
  container.querySelectorAll("[data-drill]").forEach((b) => b.addEventListener("click", () => ctx.onDrill?.(b.getAttribute("data-drill"))));
  container.querySelector("[data-contract]")?.addEventListener("toggle", (ev) => ctx.onToggleContract?.(ev.currentTarget.open));
  if (cb) updateDrillPill(container, cb.drill);
  container.querySelector("[data-jump-ch]")?.addEventListener("click", (ev) => {
    const card = container.querySelector(`[data-ch="${CSS.escape(ev.currentTarget.getAttribute("data-jump-ch"))}"]`);
    card?.scrollIntoView({ block: "start", behavior: "smooth" });
  });
  container.querySelectorAll("[data-watch-fail]").forEach((b) =>
    b.addEventListener("click", () => {
      const res = evalMap.get(b.getAttribute("data-watch-fail"));
      if (res) ctx.onWatchFail(res);
    })
  );
  container.querySelectorAll("[data-reveal]").forEach((b) =>
    b.addEventListener("click", () => {
      const [id, lvl] = b.getAttribute("data-reveal").split(":");
      ctx.onReveal(id, Number(lvl));
    })
  );
  container.querySelectorAll("[data-locate]").forEach((b) =>
    b.addEventListener("click", () => {
      const [id, idx] = b.getAttribute("data-locate").split(":");
      const res = evalMap.get(id);
      const d = res ? nudgesForChallenge(ctx.diffs, res, ctx.level.id).nudges[Number(idx)] : null;
      if (d) ctx.onLocate(d);
    })
  );
}

// ============================================================================ Trace tab

function nodeChip(graph, id) {
  if (!id) return `<span class="node-chip is-ext"><span class="node-dot"></span>outside</span>`;
  const n = graph.nodes.find((x) => x.id === id);
  return `<span class="node-chip type-${esc(n?.type || "service")}"><span class="node-dot"></span>${esc(n?.label || id)}</span>`;
}

function requestEditorHtml(draft, v, workspaceId) {
  return `<div class="req-editor" id="req-editor">
    <div class="req-line">
      <select class="field-select req-method" id="req-method" aria-label="HTTP method">
        ${["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => `<option value="${m}" ${m === draft.method ? "selected" : ""}>${m}</option>`).join("")}
      </select>
      <input type="text" class="field-input mono" id="req-path" value="${esc(draft.path)}" aria-label="Request path, including any ?query=params" title="Path and query string, e.g. /v1/search?q=raft&amp;k=5" spellcheck="false" />
    </div>
    <div class="field-row"><label class="field-label" for="req-headers">Headers <span class="label-hint">JSON object</span></label>
      <input type="text" class="field-input mono ${v.headersError ? "is-invalid" : ""}" id="req-headers" value="${esc(draft.headersText)}" spellcheck="false" /></div>
    <div class="field-row" id="req-body-row" ${draft.method === "GET" ? "hidden" : ""}><label class="field-label" for="req-body">Body <span class="label-hint">JSON object</span></label>
      <textarea class="field-textarea code-area ${v.bodyError ? "is-invalid" : ""}" rows="5" id="req-body" spellcheck="false">${esc(draft.bodyText)}</textarea></div>
    <div class="inline-error" id="req-error" role="alert" ${v.valid ? "hidden" : ""}>${esc(v.firstError || "")}</div>
    <div class="btn-row">
      <button type="button" class="btn btn-solid btn-sm grow" id="btn-trace-send" data-send-btn ${v.valid ? "" : "disabled"}>${icon("bolt", 14)} Send</button>
      <button type="button" class="btn btn-quiet btn-sm" id="btn-trace-burst" data-send-btn ${v.valid ? "" : "disabled"}>Burst ×6</button>
    </div>
    <div class="curl-box"><div class="section-head"><span class="kicker">Same request from your terminal</span>
      <button type="button" class="btn btn-quiet btn-xs" data-copy-curl>${icon("copy", 12)} Copy</button></div>
      <pre class="code-box" id="req-curl">${esc(buildCurl(draft, location.origin, workspaceId))}</pre></div>
  </div>`;
}

/** Update everything derived from the draft WITHOUT re-rendering inputs (keeps focus + caret). */
export function refreshDraftUi(container, draft, workspaceId = null) {
  const v = validateDraft(draft);
  const curl = container.querySelector("#req-curl");
  if (curl) curl.textContent = buildCurl(draft, location.origin, workspaceId);
  const err = container.querySelector("#req-error");
  if (err) {
    err.hidden = v.valid;
    err.textContent = v.firstError || "";
  }
  container.querySelector("#req-headers")?.classList.toggle("is-invalid", Boolean(v.headersError));
  container.querySelector("#req-body")?.classList.toggle("is-invalid", Boolean(v.bodyError));
  container.querySelector("#req-path")?.classList.toggle("is-invalid", Boolean(v.pathError));
  const bodyRow = container.querySelector("#req-body-row");
  if (bodyRow) bodyRow.hidden = draft.method === "GET";
  const m = container.querySelector("[data-req-method]");
  if (m) {
    m.textContent = draft.method;
    m.className = `method-tag m-${draft.method}`;
  }
  const p = container.querySelector("[data-req-path]");
  if (p) p.textContent = draft.path;
  container.querySelector(".req-bar")?.classList.toggle("has-error", !v.valid);
  return v;
}

export function setActiveHop(container, idx) {
  container.querySelectorAll("[data-hop-idx]").forEach((el) => {
    const on = Number(el.getAttribute("data-hop-idx")) === idx;
    el.classList.toggle("is-active", on);
    if (on) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
}

export function renderTracePane(ctx) {
  const { container, reqDraft, lastTrace, burst, graph, activeHop } = ctx;
  const v = validateDraft(reqDraft);
  const editorOpen = ctx.editorOpen || !lastTrace;

  const reqBar = lastTrace
    ? `<div class="req-bar ${v.valid ? "" : "has-error"}">
        <span class="method-tag m-${esc(reqDraft.method)}" data-req-method>${esc(reqDraft.method)}</span>
        <code class="req-bar-path" data-req-path>${esc(reqDraft.path)}</code>
        <button type="button" class="btn btn-quiet btn-xs" id="btn-toggle-editor" aria-expanded="${editorOpen}">Edit <span class="caret ${editorOpen ? "is-open" : ""}">▾</span></button>
        <button type="button" class="btn btn-quiet btn-xs" data-copy-curl>${icon("copy", 12)} Copy cURL</button>
      </div>`
    : `<span class="kicker">Request builder</span>`;

  const burstStrip = burst
    ? `<div class="burst-strip" role="group" aria-label="Burst results">
        <span class="kicker">Burst ×${burst.traces.length}</span>
        <div class="burst-cells">${burst.traces
          .map((t, i) => `<button type="button" class="burst-cell ${statusClass(t.status)} ${i === burst.idx ? "is-active" : ""}" data-burst-idx="${i}" title="Request ${i + 1}: HTTP ${t.status} · ${t.totalLatencyMs}ms — click to inspect &amp; replay"><span>${i + 1}</span><strong>${t.status}</strong></button>`)
          .join("")}</div>
        <button type="button" class="btn btn-quiet btn-xs" id="btn-replay-burst">${icon("play", 11)} Replay all</button>
      </div>`
    : "";

  let waterfall = "";
  if (lastTrace) {
    const totalMs = Math.max(1, lastTrace.totalLatencyMs);
    const sqliteIds = new Set(graph.nodes.filter((n) => n.type === "database" || n.type === "authz").map((n) => n.id));
    waterfall = lastTrace.hops
      .map((h, idx) => {
        const left = Math.min(98, (h.offsetMs / totalMs) * 100);
        const width = Math.max(2, Math.min(100 - left, (h.latencyMs / totalMs) * 100));
        const dbNode = h.sql && sqliteIds.has(h.toId) ? graph.nodes.find((n) => n.id === h.toId) : null;
        return `<li class="hop st-${esc(h.status)} ${idx === activeHop ? "is-active" : ""}" data-hop-idx="${idx}" tabindex="0">
          <div class="hop-top">
            <span class="hop-idx">${idx + 1}</span>
            <strong class="hop-action">${esc(h.action)}</strong>
            <span class="proto-tag">${esc(h.protocol)}</span>
            <span class="hop-ms">${h.latencyMs}ms</span>
          </div>
          <div class="hop-route">${nodeChip(graph, h.fromId)}<span class="edge-arrow">→</span>${nodeChip(graph, h.toId)}</div>
          <div class="hop-bar" aria-hidden="true"><span style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%"></span></div>
          ${h.detail ? `<p class="hop-detail">${richText(h.detail)}</p>` : ""}
          ${h.sql ? `<pre class="hop-sql sql-code">${highlightSql(h.sql)}</pre>` : ""}
          ${dbNode ? `<button type="button" class="link-btn" data-see-rows="${esc(dbNode.id)}">See rows in ${esc(dbNode.label)} →</button>` : ""}
        </li>`;
      })
      .join("");
  }

  const violations = (lastTrace?.violations || []).map((x) => `<div class="inline-error"><strong>${esc(x.code)}</strong> ${richText(x.message)}</div>`).join("");

  container.innerHTML = `
    <div class="trace-top">
      ${reqBar}
      ${editorOpen ? requestEditorHtml(reqDraft, v, ctx.workspaceId) : ""}
      ${burstStrip}
      ${
        lastTrace
          ? `<div class="trace-summary">
               <span class="status-pill ${statusClass(lastTrace.status)}">HTTP ${lastTrace.status}</span>
               <span class="trace-meta">${lastTrace.hops.length} hops · ${lastTrace.totalLatencyMs}ms</span>
               <span class="trace-keys"><kbd>←</kbd><kbd>→</kbd> step</span>
               <button type="button" class="btn btn-quiet btn-xs" id="btn-replay-last">${icon("play", 11)} Replay</button>
             </div>${violations}`
          : ""
      }
    </div>
    ${
      lastTrace
        ? `<ol class="waterfall" id="waterfall" aria-label="Hop-by-hop waterfall">${waterfall}</ol>
           <details class="response-box"><summary>Response payload <span class="status-pill ${statusClass(lastTrace.status)}">${lastTrace.status}</span></summary>
             <pre class="code-box">${esc(JSON.stringify(lastTrace.response, null, 2))}</pre></details>`
        : `<div class="empty-box trace-empty">No trace yet. Press <kbd>S</kbd> or <strong>Send</strong> to fire this request through your canvas and watch every hop, SQL statement and latency land here.</div>`
    }
  `;

  const on = (sel, evt, fn) => container.querySelector(sel)?.addEventListener(evt, fn);
  on("#req-method", "change", (ev) => ctx.onUpdateDraft({ method: ev.target.value }));
  on("#req-path", "input", (ev) => ctx.onUpdateDraft({ path: ev.target.value }));
  on("#req-headers", "input", (ev) => ctx.onUpdateDraft({ headersText: ev.target.value }));
  on("#req-body", "input", (ev) => ctx.onUpdateDraft({ bodyText: ev.target.value }));
  on("#btn-trace-send", "click", () => ctx.onSend());
  on("#btn-trace-burst", "click", () => ctx.onBurst());
  on("#btn-toggle-editor", "click", () => ctx.onToggleEditor());
  on("#btn-replay-last", "click", () => ctx.onReplay());
  on("#btn-replay-burst", "click", () => ctx.onReplayBurst());
  container.querySelectorAll("[data-copy-curl]").forEach((b) => b.addEventListener("click", () => ctx.onCopyCurl()));
  container.querySelectorAll("[data-burst-idx]").forEach((b) => b.addEventListener("click", () => ctx.onPickBurst(Number(b.getAttribute("data-burst-idx")))));
  container.querySelectorAll("[data-see-rows]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      ctx.onSeeRows(b.getAttribute("data-see-rows"));
    })
  );
  container.querySelectorAll("[data-hop-idx]").forEach((el) => {
    el.addEventListener("click", () => ctx.onSelectHop(Number(el.getAttribute("data-hop-idx"))));
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        ctx.onSelectHop(Number(el.getAttribute("data-hop-idx")));
      }
    });
  });
}

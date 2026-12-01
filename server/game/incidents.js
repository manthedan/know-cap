import { WorkspaceRuntime } from "../engine/runtime.js";
import { runSingleChallenge } from "../engine/evaluator.js";

/**
 * Game-only attack scripts. Same contract as the evaluator's challenges: drive a fresh runtime with
 * real requests and return { passed, summary }.
 */
const CUSTOM_INCIDENTS = {
  "07-job-scheduler": {
    retry_dup(rt) {
      const submit = () => rt.sendRequest({ method: "POST", path: "/v1/jobs", headers: { "Idempotency-Key": "idem_retry_storm" }, body: { tenant_id: "team_retry", type: "send-digest" } });
      submit();
      const second = submit();
      const dbNode = rt.topo.byType("database")[0];
      const db = dbNode ? rt.sqliteNodes.get(dbNode.id) : null;
      const count = Number(db?.get("SELECT COUNT(*) AS c FROM jobs WHERE tenant_id = 'team_retry'").row?.c ?? 0);
      const passed = count === 1 && second.response?.deduplicated === true;
      return {
        passed,
        summary: passed ? "The retried submit returned the original job — 1 row in SQLite, no duplicate work." : `The retry created a second job (${count} rows for one Idempotency-Key)!`,
      };
    },
  },
  "08-rate-limiter": {
    brownout(rt) {
      const cacheNode = rt.topo.byType("cache")[0];
      if (cacheNode) rt.setFault(cacheNode.id, { latencyMs: 400 });
      const gw = rt.topo.byType("gateway")[0];
      const lat = [];
      for (let i = 0; i < 3; i++) {
        const tr = rt.sendRequest({ method: "POST", path: "/v1/check", headers: { "X-API-Key": "k_brownout" }, body: { cost: 1 }, simOptions: { gatewayId: gw?.id } });
        lat.push(tr.totalLatencyMs);
      }
      const fast = lat.filter((ms) => ms < 100).length;
      const passed = fast >= 2;
      return {
        passed,
        summary: passed
          ? `Local batch lease absorbed the brownout: ${fast}/3 checks never touched Redis (${lat.join(" / ")} ms).`
          : `Every check paid the Redis round-trip (${lat.join(" / ")} ms) — the limiter is now the slowest thing in the stack!`,
      };
    },
  },
  "21-durable-workflows": {
    resume_replay(rt) {
      const tr = rt.sendRequest({ method: "POST", path: "/v1/workflows", body: { workflow_id: "wf_resume" }, simOptions: { crashAfterSideEffectStep: "ship_order" } });
      const skipped = tr.response?.skipped_replayed || [];
      const passed = tr.response?.status === "COMPLETED" && skipped.includes("charge_card");
      return {
        passed,
        summary: passed
          ? `Restart resumed from history: skipped ${skipped.join(" + ")} and only re-ran the unfinished step.`
          : "The restart re-executed every step from the top — including the charge — instead of resuming!",
      };
    },
  },
};

/** One hop / trace, trimmed to what the board needs to animate it. */
export function slimTrace(tr) {
  return {
    id: tr.traceId,
    m: tr.request?.method,
    p: tr.request?.path,
    s: tr.status,
    ms: tr.totalLatencyMs,
    v: (tr.violations || []).map((v) => v.code),
    hops: (tr.hops || []).slice(0, 14).map((h) => ({ f: h.fromId, t: h.toId, e: h.edgeId, st: h.status, a: h.action, d: h.detail, ms: h.latencyMs })),
  };
}

/**
 * Runs one incident against a fresh clone of `graph`. Never throws.
 * Returns { passed, summary, traces } — `traces` is the whole attack, oldest first.
 */
export function runIncident(levelId, incident, graph) {
  const rt = new WorkspaceRuntime(graph, levelId);
  try {
    const custom = CUSTOM_INCIDENTS[levelId]?.[incident.id];
    const out = custom ? custom(rt) : runSingleChallenge(levelId, incident.id, rt);
    return { passed: Boolean(out.passed), summary: out.summary, traces: rt.traces.slice(-12).map(slimTrace) };
  } catch (err) {
    return { passed: false, summary: `Runtime error: ${err.message}`, traces: [] };
  } finally {
    rt.closeAllSqlite();
  }
}

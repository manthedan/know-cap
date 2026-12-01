import test from "node:test";
import assert from "node:assert/strict";
import { ALL_LEVELS } from "../server/levels/index.js";
import { evaluateLevelChallenges } from "../server/engine/evaluator.js";
import { WorkspaceRuntime } from "../server/engine/runtime.js";

test("All 12 Core Patterns exist and pass 100% on solutionGraph while starterGraph passes Happy Path and fails Chaos", () => {
  const basisLevels = ALL_LEVELS.filter((l) => l.code.startsWith("P"));
  assert.equal(basisLevels.length, 12, "Expected all 12 core patterns");

  for (const level of basisLevels) {
    const starterReport = evaluateLevelChallenges(level.id, level.starterGraph);
    assert.equal(
      starterReport.results[0].passed,
      true,
      `[${level.code} ${level.id}] starterGraph should pass Challenge 1 (Happy Path), got: ${starterReport.results[0].summary}`
    );
    assert.equal(
      starterReport.allPassed,
      false,
      `[${level.code} ${level.id}] naive starterGraph should fail at least one chaos/scale challenge`
    );

    const solutionReport = evaluateLevelChallenges(level.id, level.solutionGraph);
    for (const r of solutionReport.results) {
      assert.equal(
        r.passed,
        true,
        `[${level.code} ${level.id}] solutionGraph failed "${r.title}": ${r.summary}`
      );
    }
    assert.equal(solutionReport.stars, 3, `[${level.code}] solution should earn 3 stars`);
  }
});

test("Freebuild Sandbox supports live SQLite DDL schema editing and auto-REST CRUD flow", () => {
  const sandbox = ALL_LEVELS.find((l) => l.id === "sandbox");
  const rt = new WorkspaceRuntime(sandbox.starterGraph, "sandbox");

  // Edit SQLite schema to a brand-new custom `orders` table
  const schemaRes = rt.applyNodeSchema(
    "db",
    `CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer TEXT NOT NULL,
      item TEXT NOT NULL,
      price_cents INTEGER NOT NULL
    );`
  );
  assert.equal(schemaRes.ok, true);
  assert.equal(schemaRes.tables[0].name, "orders");

  // Fire POST /v1/orders through Client -> Gateway -> REST API -> SQLite
  const postTrace = rt.sendRequest({
    method: "POST",
    path: "/v1/orders",
    body: { customer: "ada", item: "espresso", price_cents: 450 },
  });
  assert.equal(postTrace.status, 201);
  assert.equal(postTrace.response.inserted.customer, "ada");
  assert.ok(postTrace.hops.length >= 4, "Should trace Client -> GW -> API -> SQLite");

  // First GET misses cache and reads SQLite; second GET hits Redis Cache!
  const get1 = rt.sendRequest({ method: "GET", path: "/v1/orders" });
  assert.equal(get1.status, 200);
  assert.equal(get1.response.cached, false);
  assert.equal(get1.response.rows.length, 1);
  assert.equal(get1.response.rows[0].item, "espresso");

  const get2 = rt.sendRequest({ method: "GET", path: "/v1/orders" });
  assert.equal(get2.status, 200);
  assert.equal(get2.response.cached, true);

  // Crash SQLite DB and verify error propagation
  rt.setFault("db", { crashed: true });
  const errTrace = rt.sendRequest({
    method: "POST",
    path: "/v1/orders",
    body: { customer: "grace", item: "tea", price_cents: 300 },
  });
  assert.equal(errTrace.status, 503);

  rt.closeAllSqlite();
});

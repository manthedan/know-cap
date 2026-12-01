import test from "node:test";
import assert from "node:assert/strict";
import { createAppServer } from "../server/index.js";

test("HTTP server serves frontend, REST APIs, real SQLite schema edits, and live /sandbox proxy", async () => {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Static HTML & JS syntax reachable
    const htmlRes = await fetch(`${base}/studio.html`); // the whiteboard studio; `/` is now the on-call game
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("Know CAP"));

    // 2. Levels API returns 12 basis vectors + sandbox
    const levelsRes = await fetch(`${base}/api/levels`);
    const levelsJson = await levelsRes.json();
    assert.equal(levelsJson.levels.length, 13);

    // 3. Load Freebuild Sandbox & hit live /sandbox/v1/notes via real HTTP
    const loadRes = await fetch(`${base}/api/workspace/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ levelId: "sandbox", variant: "starter" }),
    });
    assert.equal(loadRes.status, 200);

    const postNote = await fetch(`${base}/sandbox/v1/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ author: "curl_user", title: "Live Proxy", body: "Flows through real SQLite" }),
    });
    assert.equal(postNote.status, 201);
    const postJson = await postNote.json();
    assert.equal(postJson.inserted.author, "curl_user");

    // 4. Query SQLite live via /api/workspace/query
    const qRes = await fetch(`${base}/api/workspace/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodeId: "db", sql: "SELECT author, title FROM notes WHERE author = 'curl_user'" }),
    });
    const qJson = await qRes.json();
    assert.equal(qJson.ok, true);
    assert.equal(qJson.rows.length, 1);
    assert.equal(qJson.rows[0].title, "Live Proxy");

    // 5. Evaluate a Basis Vector level over HTTP
    const b08 = levelsJson.levels.find((l) => l.id === "18-contention-reservations");
    const evalRes = await fetch(`${base}/api/workspace/evaluate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ levelId: b08.id, graph: b08.solutionGraph }),
    });
    const evalJson = await evalRes.json();
    assert.equal(evalJson.allPassed, true);
    assert.equal(evalJson.stars, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
